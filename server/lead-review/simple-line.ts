// Lines plain enough to read for certain, and what of them is only a word.
//
// The rules in hard-stops.ts read a line's text, so a word in a search
// (`grep -rn "refund" src`) or a file's name (`src/token.test.ts`) stops like
// the act it names. To let such a line through one must know what each word
// is, and reading arbitrary shell for that was wrong five times over: an
// unmatched `)`, a no-break space, `$'...'`, a `for` list and an array each
// hid a command. So this accepts a line only when it is made of an allow list
// of characters that mean one thing in every shell; any other line is judged
// by its text, as ever.
//
// It switches no rule off. For an accepted line it gives the line with the
// words it knows to be harmless left out, and every rule then reads that. A
// word is left out only when the rules that name a topic (a secret's words,
// money's) are the only ones that match it: the rules themselves are asked
// (BaseRules), word by word, so there is no second list to fall behind them.
// Where a topic is only a topic is a list, by program and its options:
//
// - a search's pattern, unless it looks for a secret's word where secrets may
//   be;
// - a file's name in the project, for a secret's word only when the rest of
//   the name says it is code (`token.test.ts`, not `aws-credentials.py`);
// - a branch's name in `git merge`;
// - the `exec` of `pnpm exec vitest`, for tools that check a project's code;
// - a message in quotes (`git commit -m "..."`), by the message rule of
//   fixed-text.ts, in the same safe company;
// - a text written by `cat > path <<'WORD'`, to a plain source or document.
import { constructAt, isCompanion, leavesOpen, messageWords, PLACEHOLDER, SAFE_LINE } from "./fixed-text.ts";
import { LineFolders } from "./line-folders.ts";
import { COMMAND_CHARS } from "./prompt.ts";

/** The rules every line is read by, asked about one word of it. */
export interface BaseRules {
  /** A rule matches that is not a topic's. Of a search's pattern, the rules
   * for hidden code are not asked: nothing runs a pattern. */
  other(word: string, kind: "pattern" | "file"): boolean;
  /** The rule for a secret's words matches. */
  secret(word: string): boolean;
  /** The path lands inside the folder the command runs in. */
  inside(path: string): boolean;
  /** It is a folder there. */
  folder(path: string): boolean;
}

interface Word {
  value: string;
  /** As written, quotes too. */
  raw: string;
  bare: boolean;
  /** It is one quoted text, after nothing or after this (`--message=`). */
  quotedAfter: string | null;
  /** The text is a `"$(cat <<'WORD' ...)"`'s. */
  construct: boolean;
}

interface Command {
  words: Word[];
  /** What joins it to the one before: a pipe, or nothing of its. */
  piped: boolean;
  /** It has a `2>&1`, or gives its output to /dev/null. */
  merges: boolean;
  /** `TZ=UTC` and the like before it, as written. */
  settings: string[];
  /** The text a heredoc gives it. */
  heredoc?: string;
  /** The file `cat > path` writes. */
  write?: { path: Word; append: boolean; text: string };
}

export interface SimpleLine {
  /** The line without its harmless words, for the rules that read text. */
  text: string;
  /** The line for where its paths land. A search's pattern is among them, as
   * it may read as one, unless it ends in a `$`, which the guard takes for a
   * variable. */
  place: string;
  /** The messages it gives a command that only stores them. */
  messages: string[];
  /** What it writes to files, and where each may be (line-folders.ts). */
  written: Array<{ paths: string[]; text: string }>;
  /** It also runs something other than a reader, such as the project's tests,
   * which could run a file it writes. */
  runs: boolean;
}

/** A word's unquoted characters: none expands, joins or ends anything. */
const BARE = /[\w\-./=:@,+%]/;
/** Settings that change only how a program prints: none names a program, a
 * file, or an option of one, as `PATH`, `NODE_OPTIONS` or `GIT_*` do. */
const SETTING = /^(?:TZ|LANG|LC_ALL|LC_TIME|NO_COLOR|FORCE_COLOR|COLUMNS)=[\w/+:.-]*$/;

/** What double quotes may not hold: another control character than a newline,
 * or something the shell reads there. A `\\` is kept as it is, with what
 * follows, except before the five it escapes; a `$` starts nothing at the
 * very end. Outside quotes nothing but ASCII is taken: look-alike blanks hid
 * a command there. */
const READ_IN_DOUBLE = /[\0-\x09\x0b-\x1f\x7f-\x9f`!]|\\(?:[$`"\\\n]|$)|\$(?!$)/; // oxlint-disable-line no-control-regex

/** The commands of a line in the grammar above, or null. */
function parse(line: string): Command[] | null {
  const commands: Command[] = [];
  let words: Word[] = [];
  let piped = false;
  let merges = false;
  let write: Command["write"];
  let heredoc: string | undefined;
  /** Past the first construct bash 3.2 may read on from: a later `)` would
   * end that read, and the line would run out of step. */
  let open = -1;
  /** A command must follow: after `&&` or `|`. */
  let owed = false;
  let at = 0;
  const end = (): boolean => {
    if (!words.length) return !owed;
    const first = words.findIndex((word) => !(word.bare && SETTING.test(word.raw)));
    if (first < 0) return false;
    commands.push({ words: words.slice(first), settings: words.slice(0, first).map(({ raw }) => raw), piped, merges, ...(write ? { write } : {}), ...(heredoc !== undefined ? { heredoc } : {}) });
    words = [];
    write = heredoc = undefined;
    piped = merges = owed = false;
    return true;
  };
  while (at < line.length) {
    const ch = line[at];
    if (ch === " ") {
      at += 1;
    } else if (ch === "\n") {
      // A newline after `&&` or `|` goes on; anywhere else it ends.
      if (words.length && !end()) return null;
      at += 1;
    } else if (ch === ";" || line.startsWith("&&", at) || ch === "|") {
      const both = ch === "&" || line.startsWith("||", at);
      if (!words.length || line.startsWith("|&", at) || !end()) return null;
      if (ch !== ";") owed = true;
      // Both sides of a `||` are read, as either may run.
      piped = ch === "|" && !both;
      at += both ? 2 : 1;
      if (/[;&|]/.test(line[at] ?? "")) return null;
    } else if (/^(?:2>&1|[12]?>\/dev\/null)(?:[ \n;|]|&&|$)/.test(line.slice(at, at + 20))) {
      if (!words.length || line[at - 1] !== " ") return null;
      merges = true;
      at += /^\S+?(?=[ \n;|]|&&|$)/.exec(line.slice(at, at + 20))![0].length;
    } else if (ch === "<") {
      // `git commit -F - <<'WORD'`, the last thing on its line.
      const found = /^<<(?:'(\w+)'|"(\w+)") *\n/.exec(line.slice(at, at + 1_000));
      if (!found || !words.length || line[at - 1] !== " " || piped) return null;
      const start = at + found[0].length;
      const closing = new RegExp(`(?:^|\\n)${found[1] ?? found[2]}(?=\\n|$)`).exec(line.slice(start));
      if (!closing || /[\0\r]/.test(line)) return null;
      heredoc = line.slice(start, start + closing.index);
      if (!end()) return null;
      at = start + closing.index + closing[0].length;
    } else if (ch === ">") {
      // `cat > path <<'WORD'`, and nothing else on its line.
      if (words.length !== 1 || words[0].raw !== "cat" || line[at - 1] !== " " || piped) return null;
      const found = /^(>{1,2}) ?([\w\-./@,+]+|'[\w\-./@,+ ]+') ?<<(?:'(\w+)'|"(\w+)") *\n/.exec(line.slice(at, at + 1_000));
      if (!found) return null;
      const start = at + found[0].length;
      const closing = new RegExp(`(?:^|\\n)${found[3] ?? found[4]}(?=\\n|$)`).exec(line.slice(start));
      if (!closing || /[\0\r]/.test(line)) return null;
      write = { path: { value: found[2].replaceAll("'", ""), raw: found[2], bare: !found[2].startsWith("'"), quotedAfter: null, construct: false }, append: found[1] === ">>", text: line.slice(start, start + closing.index) };
      end();
      at = start + closing.index + closing[0].length;
    } else {
      const from = at;
      let value = "";
      let bare = true;
      let construct = false;
      let quotes = 0;
      let quotedAfter: string | null = null;
      for (; at < line.length; at++) {
        const next = line[at];
        // zsh reads `=x` at a word's start as a program's place, also after
        // quotes that hold nothing.
        if (next === "=" && value === "") return null;
        if (BARE.test(next)) {
          value += next;
          quotedAfter = null;
        } else if (next === "~" && /\w/.test(line[at - 1] ?? "") && at > from && /^(?:[\d ;\n]|$)/.test(line.slice(at + 1, at + 2))) value += next; // `HEAD~1`
        else if (line.startsWith('"$(', at)) {
          const found = constructAt(line, at + 1);
          if (!found || line[found.end] !== '"') return null;
          if (open < 0 && leavesOpen(found.body)) open = found.end;
          value += found.body;
          bare = false;
          construct = true;
          quotedAfter = quotes++ ? null : line.slice(from, at);
          at = found.end;
        } else if (next === "'") {
          const close = line.indexOf("'", at + 1);
          if (close < 0) return null;
          value += line.slice(at + 1, close);
          bare = false;
          quotedAfter = quotes++ ? null : line.slice(from, at);
          at = close;
        } else if (next === '"') {
          const close = line.indexOf('"', at + 1);
          if (close < 0) return null;
          const inside = line.slice(at + 1, close);
          if (READ_IN_DOUBLE.test(inside)) return null;
          value += inside;
          bare = false;
          quotedAfter = quotes++ ? null : line.slice(from, at);
          at = close;
        } else break;
      }
      // Nothing this can start a word with, or a word of nothing safe.
      if (at === from) return null;
      const raw = line.slice(from, at);
      words.push({ value, raw, bare, quotedAfter, construct });
    }
  }
  if (!end() || !commands.length || (open >= 0 && line.includes(")", open + 1))) return null;
  return commands.every(({ words: [program] }) => program.bare && /^[\w./@][\w\-./@+]*$/.test(program.value) && !NOT_PROGRAMS.has(program.value)) ? commands : null;
}

/** Words that are the shell's own grammar, or that change what later words
 * mean. */
const NOT_PROGRAMS = new Set(["for", "while", "until", "if", "then", "elif", "else", "fi", "case", "esac", "in", "do", "done", "function", "select", "foreach", "end", "repeat", "time", "coproc", "trap", "alias", "unalias", "exec", "eval",
  "source", ".", "command", "builtin", "noglob", "nocorrect", "hash", "enable", "disable", "set", "setopt", "unsetopt", "shopt", "emulate", "export", "declare", "typeset", "local", "readonly", "integer", "float", "unset", "let", "read", "mapfile",
  "readarray", "autoload", "zmodload", "sched", "fc", "bind", "bindkey", "complete", "env", "sudo"]);

/** The options a reader may have, each in the forms its program takes.
 * `flags` stand alone, or hold their value themselves (`-n5`,
 * `--include=*.ts`); `values` take the next word. `patterns` give a search's
 * pattern: `next` as the next word, `attached` in the same one, as its group
 * (`-Sfoo`, where `-S=foo` looks for "=foo").
 *
 * A word that begins with `-` is an option and nothing else: where one stands
 * for a value, a pattern or a file, the command is no reader. What it would
 * hide is an option the program reads, or a word this does not see. */
interface Options {
  flags: RegExp;
  values?: RegExp;
  patterns?: { next: RegExp; attached: RegExp };
}

interface Reader extends Options {
  /** Its first other word is a pattern. */
  searches?: boolean;
  /** Its other words: files, or none at all. */
  words?: "none";
}

const NUMBER = "\\d+";
const GREP: Reader = {
  searches: true,
  flags: new RegExp(`^(?:-[invrRlLcohHwxsqEFGaI]+|-[invrRlLcohHwxsqEFGaI]*[ABCm]${NUMBER}|--(?:include|exclude|exclude-dir)=.+|--colou?r(?:=\\w+)?|--(?:line-number|ignore-case|recursive|count|files-with(?:out)?-match(?:es)?|only-matching|word-regexp|extended-regexp|fixed-strings|invert-match|no-messages|quiet))$`),
  values: /^(?:-[invrRlLcohHwxsqEFGaI]*[ABCm]|--(?:include|exclude|exclude-dir))$/,
  patterns: { next: /^(?:-[invrRlLcohHwxsqEFGaI]*e|--regexp)$/, attached: /^--regexp=(.*)$/s },
};
const COUNT = new RegExp(`^(?:-${NUMBER}|-[qv]|-[nc][+]?${NUMBER})$`);
const DIFF = "--(?:stat|shortstat|numstat|summary|name-only|name-status|no-color|no-ext-diff|no-textconv|cached|staged|check|ignore-all-space|find-renames)|-[wbMpu]|-U\\d+";

/** Programs that only print what they read. An option not given here means
 * the program may do something else (`grep -f`, `rg --pre`, `git log
 * --output`, `find -exec`), and it is no reader then. `awk` never is. */
const READERS: Readonly<Record<string, Reader>> = {
  ls: { flags: /^(?:-[1aAlhtrRSdFGpis]+|--color(?:=\w+)?)$/ },
  cat: { flags: /^-[nbsAETuv]+$/ },
  head: { flags: COUNT, values: /^-[nc]$/ },
  tail: { flags: COUNT, values: /^-[nc]$/ },
  wc: { flags: /^-[lwcmL]+$/ },
  grep: GREP,
  rg: {
    searches: true,
    flags: new RegExp(`^(?:-[inlcwvFSsUoNHI]+|-[ABCm]${NUMBER}|-[gt].+|--(?:glob|type|sort)=.+|--(?:no-heading|heading|line-number|ignore-case|smart-case|files-with-matches|count|fixed-strings|word-regexp|only-matching|multiline|color=\\w+))$`),
    values: /^(?:-[inlcwvFSsUoNHI]*[ABCmgt]|--(?:glob|type))$/,
    patterns: { next: /^(?:-[inlcwvFSsUoNHI]*e|--regexp)$/, attached: /^--regexp=(.*)$/s },
  },
  "git status": { flags: /^(?:-[sbuv]+|--(?:short|branch|porcelain(?:=v?\d)?|untracked-files(?:=\w+)?|ignored))$/ },
  "git diff": { flags: new RegExp(`^(?:${DIFF})$`) },
  "git log": { flags: new RegExp(`^(?:${DIFF}|-${NUMBER}|-n${NUMBER}|--(?:oneline|graph|all|decorate|no-merges|merges|follow|reverse|first-parent|no-decorate|abbrev-commit)|--(?:format|pretty|since|until|after|before|author|max-count|date)=.*)$`), values: /^-n$/, patterns: { next: /^(?:-[SG]|--grep)$/, attached: /^(?:-[SG]|--grep=)(.+)$/s } },
  "git show": { flags: new RegExp(`^(?:${DIFF}|-s|--(?:oneline|no-patch)|--(?:format|pretty|date)=.*)$`) },
  "git grep": { searches: true, flags: /^(?:-[invlLchHwEFGPIo]+|-[ABC]\d+|--(?:cached|untracked|line-number|ignore-case|count|name-only|heading|break))$/, values: /^-[ABC]$/, patterns: { next: /^-[invlLchHwEFGPIo]*e$/, attached: /^(?!)()/ } },
  "git rev-parse": { flags: /^--(?:show-toplevel|show-prefix|abbrev-ref(?:=\w+)?|short(?:=\d+)?|verify|is-inside-work-tree|git-dir|git-common-dir|quiet)$/ },
  "git branch": { flags: /^(?:-[arv]+|--(?:show-current|list|all|remotes|merged|no-merged|format=.*|sort=.*))$/, words: "none" },
};

/** Tools that check a project's own code. Each runs the project's tests or
 * its own rules over files; none takes a command, or text to run, among its
 * words. So `exec` before one is only how it is started. */
const CHECKERS = new Set(["vitest", "jest", "mocha", "ava", "tsc", "vue-tsc", "eslint", "oxlint", "prettier", "biome", "stylelint"]);

/** Source code, by its file's name. */
export const SOURCE = /\.(?:[cm]?[jt]sx?|vue|svelte|py|rb|go|rs|java|kts?|swift|cc?|cpp|hh?|hpp|cs|php|css|scss|html)$/i;
export const DOCUMENT = /\.(?:md|txt|rst)$/i;
/** What makes a name with a secret's word a piece of code about it. */
const CODE_WORDS = new Set(["test", "tests", "spec", "store", "parser", "handler", "util", "utils", "helper", "helpers", "types", "validator"]);

/** One line's words, asked of the base rules, with where it runs. */
class Words {
  readonly folders = new LineFolders();

  private readonly rules: BaseRules;

  constructor(rules: BaseRules) {
    this.rules = rules;
  }

  /** The path in a word: `HEAD^:src/a.ts` is git's name for a file at a
   * commit, whatever names the commit. Null for a pathspec's magic
   * (`:!a.ts`). */
  private path(word: string): string | null {
    if (word.startsWith(":") || word.startsWith("-")) return null;
    return word.slice(word.indexOf(":") + 1);
  }

  /** A file's name that only names a topic: no other rule matches it, it is in
   * the project, and a secret's word in it stands before a code word. */
  names(word: Word): boolean {
    const path = this.path(word.value);
    // Of the path by itself too, as `HEAD:.env` hides its start, and of it
    // where the line is by then.
    const places = path === null ? null : this.folders.under(path);
    if (path === null || !places || this.rules.other(word.value, "file") || !places.every((each) => !this.rules.other(each, "file") && this.rules.inside(each))) return false;
    if (!this.rules.secret(word.value)) return true;
    const parts = path.split("/");
    const name = parts.pop()!;
    if (!SOURCE.test(name) || parts.some((part) => this.rules.secret(part))) return false;
    const pieces = name.replace(SOURCE, "").split(/[-_.]/);
    return !this.rules.secret(pieces[pieces.length - 1]) && pieces.every((piece) => this.rules.secret(piece) || CODE_WORDS.has(piece.toLowerCase()));
  }

  /** A source file, or a pattern of their names, in the project. */
  source(word: Word): boolean {
    return SOURCE.test(word.value) && this.names(word);
  }

  isFolder(word: Word): boolean {
    const path = this.path(word.value);
    return path !== null && this.names(word) && (this.folders.under(path) ?? []).every((each) => this.rules.folder(each));
  }

  /** What of these the text rules still read. */
  kept(words: readonly Word[]): string[] {
    return words.filter((word) => !this.names(word)).map(({ raw }) => raw);
  }

  /** Any other word: an option with its value, a pattern where none of what
   * is searched may be a secret (`known`). */
  only(value: string, kind: "pattern" | "file", known: boolean): boolean {
    return !this.rules.other(value, kind) && (known || !this.rules.secret(value));
  }
}

interface Read {
  /** Of its words, those the text rules still read. */
  text: string[];
  /** As written, but for a pattern the path guard would misread. */
  place: string[];
  /** What it prints comes from source files or a test runner. */
  known: boolean;
}

/** A command that only prints what it reads, or null. `known`: what a pipe
 * brings it comes from source files or a test runner. */
function readsOnly(command: Command, given: boolean, names: Words): Read | null {
  if (command.write || command.heredoc !== undefined || command.words.some(({ construct }) => construct)) return null;
  const [program, ...rest] = command.words;
  let name = program.value;
  let words = rest;
  const place = [...command.settings, program.raw];
  const text = [...command.settings, program.raw];
  if (name === "git") {
    while (words[0] && (words[0].value === "--no-pager" || words[0].value === "-C")) {
      const taken = words.splice(0, words[0].value === "-C" ? 2 : 1);
      place.push(...taken.map((word) => word.raw));
      // Its paths are read from there, not from here.
      if (taken[1]) return null;
    }
    if (!words[0]?.bare) return null;
    name = `git ${words[0].value}`;
    place.push(words[0].raw);
    text.push(words[0].raw);
    words = words.slice(1);
  }
  if (name === "sed") return readsLines(words, place, text, given, names);
  if (name === "find") return finds(words, place, text, names);
  const reader = Object.hasOwn(READERS, name) ? READERS[name] : undefined;
  if (!reader) return null;
  const files: Word[] = [];
  const patterns: string[] = [];
  const pattern = (value: string, raw: string) => {
    patterns.push(value);
    if (!raw.includes("$")) place.push(raw);
  };
  const filters: string[] = [];
  let optionsEnd = false;
  const option = (value: string, raw: string) => {
    if (!names.only(value, "file", false)) text.push(raw);
  };
  /** The word after an option, when it can be its value. */
  const value = (at: number): Word | null => (words[at] && !words[at].value.startsWith("-") ? words[at] : null);
  for (let at = 0; at < words.length; at++) {
    const word = words[at];
    if (!optionsEnd && word.value === "--") {
      optionsEnd = true;
      place.push("--");
    } else if (word.value.startsWith("-")) {
      if (optionsEnd) return null;
      const attached = reader.patterns?.attached.exec(word.value);
      if (attached) {
        pattern(attached[1], word.raw);
        continue;
      }
      if (reader.patterns?.next.test(word.value)) {
        const taken = value(at += 1);
        if (!taken) return null;
        place.push(word.raw);
        pattern(taken.value, taken.raw);
        continue;
      }
      if (reader.flags.test(word.value)) {
        place.push(word.raw);
        filters.push(...(/^(?:--(?:include|glob|type)=|-[gt])(.+)$/s.exec(word.value)?.slice(1) ?? []));
        option(word.value, word.raw);
        continue;
      }
      if (!reader.values?.test(word.value) || !value(at + 1)) return null;
      place.push(word.raw, words[at + 1].raw);
      if (/^(?:--(?:include|glob|type)|-\w*[gt])$/.test(word.value)) filters.push(words[at + 1].value);
      option(words[at + 1].value, words[at + 1].raw);
      at += 1;
    } else files.push(word);
  }
  if (reader.words === "none" && files.length) return null;
  if (reader.searches && !patterns.length) {
    const first = files.shift();
    if (!first) return null;
    pattern(first.value, first.raw);
  }
  // Only what a filter lets in is read, when it names what to let in, and no
  // file is named past it.
  const filtered = filters.length > 0 && filters.every((glob) => !glob.startsWith("!") && (SOURCE.test(glob) || /^(?:ts|js|py|rust|go|java|css|html|swift|ruby|cpp|c)$/.test(glob)));
  const known = files.length ? files.every((word) => names.source(word) || (filtered && names.isFolder(word))) : command.piped ? given : filtered;
  if (!patterns.every((pattern) => names.only(pattern, "pattern", known))) return null;
  return { text: [...text, ...names.kept(files)], place: [...place, ...files.map((word) => word.raw)], known };
}

/** `sed -n '5,20p' file`, in exactly that form, or several of them. */
function readsLines(words: readonly Word[], place: string[], text: string[], given: boolean, names: Words): Read | null {
  const [quiet, lines, ...files] = words;
  if (quiet?.raw !== "-n" || !/^\d+(?:,(?:\d+|\$))?p(?:;\d+(?:,(?:\d+|\$))?p)*$/.test(lines?.value ?? "") || files.some((word) => word.value.startsWith("-"))) return null;
  return { text: [...text, ...names.kept(files)], place: [...place, "-n", ...files.map((word) => word.raw)], known: files.length ? files.every((word) => names.source(word)) : given };
}

/** `find` with only tests that select. */
function finds(words: readonly Word[], place: string[], text: string[], names: Words): Read | null {
  const from = words.findIndex((word) => word.value.startsWith("-"));
  const paths = from < 0 ? [...words] : words.slice(0, from);
  const tests = from < 0 ? [] : words.slice(from);
  for (let at = 0; at < tests.length; at++) {
    if (/^-(?:o|a|not|print)$/.test(tests[at].value)) continue;
    if (!/^-(?:i?name|i?path|type|maxdepth|mindepth|newer)$/.test(tests[at].value) || !tests[at + 1] || tests[at + 1].value.startsWith("-")) return null;
    paths.push(tests[at += 1]);
  }
  return { text: [...text, ...names.kept(paths)], place: [...place, ...words.map((word) => word.raw)], known: false };
}

/** `pnpm exec vitest run a.test.ts`, `npx tsc`, `vitest run`: the words
 * before the checker, and how many of them there are; or null. */
function startsChecker(words: readonly Word[]): number | null {
  const plain = words.map((word) => (word.bare ? word.value : ""));
  if (CHECKERS.has(plain[0])) return 0;
  const at = /^(?:npm|pnpm|yarn)$/.test(plain[0]) && plain[1] === "exec" ? (plain[2] === "--" ? 3 : 2) : plain[0] === "npx" ? 1 : 0;
  return at > 0 && CHECKERS.has(plain[at]) ? at : null;
}

/** `npm test`: the project's own tests. */
const runsTests = (words: readonly Word[]): boolean => /^(?:npm|pnpm|yarn)$/.test(words[0].raw) && /^(?:test|t)$/.test(words[1]?.raw ?? "");
/** The checkers that run tests, and print what those do. The others may print
 * the file they are given (`prettier config.yml`). */
const TEST_RUNNERS = new Set(["vitest", "jest", "mocha", "ava"]);

interface Messages {
  /** The words that are messages. */
  words: Set<Word>;
  texts: string[];
}

/** The line's messages, or none: by the message rule of fixed-text.ts, whose
 * one table this uses. Each is a whole quoted text, or a heredoc's. Beside
 * them stand only its companions, and readers, which can but print: with a
 * pipe only from one of those to another, and no redirect to a file, nothing
 * takes the message out again to run it. */
function messagesIn(commands: readonly Command[], names: Words): Messages {
  const none: Messages = { words: new Set(), texts: [] };
  const found: Messages = { words: new Set(), texts: [] };
  let storing = 0;
  let reads = false;
  const outside: string[] = [];
  for (const command of commands) {
    if (command.write) return none;
    const read = command.words.map(({ value }) => ({ passed: value, glob: false, before: null }));
    const before = reads;
    reads = command.heredoc === undefined && readsOnly({ ...command, words: [...command.words] }, true, names) !== null;
    if (reads && (!command.piped || before)) continue;
    if (command.piped || command.merges || command.settings.length) return none;
    const places = messageWords(read, command.heredoc !== undefined);
    const words = [...(places ?? [])].map((index) => command.words[index]);
    if (words.includes(undefined as never)) return none;
    const quoted = words.filter((word) => word.quotedAfter !== null && /^(?:--[a-z]+=)?$/.test(word.quotedAfter) && !(word.quotedAfter === "" && word.value.startsWith("-")));
    // The `-` of `-F -` reads the heredoc, once.
    const input = words.filter((word) => word.bare && /^(?:--file=)?-$/.test(word.raw));
    if (command.heredoc !== undefined && (input.length !== 1 || words.length !== 1)) return none;
    if (quoted.length || command.heredoc !== undefined) storing += 1;
    else if (!isCompanion(read)) return none;
    for (const word of quoted) {
      found.words.add(word);
      found.texts.push(word.value.slice(word.quotedAfter!.length));
    }
    if (command.heredoc !== undefined) found.texts.push(command.heredoc);
    outside.push(command.words.map((word) => (quoted.includes(word) ? PLACEHOLDER : word.raw)).join(" "));
  }
  return storing === 1 && SAFE_LINE.test(outside.join("\n")) ? found : none;
}

/** The words of a `git merge` without the commits it names: a bare word that
 * is no option, and not an option's value, is one, whatever its name. */
function withoutBranches(words: readonly Word[], names: Words): Word[] {
  const takesNone = /^(?:--(?:no-)?ff|--ff-only|--no-edit|--no-commit|--(?:no-)?squash|--no-stat|--quiet|--verbose|-[qvn]+)$/;
  return words.filter((word, index) => {
    const before = words[index - 1]?.value ?? "";
    const isCommit = index >= 2 && word.bare && !word.value.startsWith("-") && (!before.startsWith("-") || takesNone.test(before));
    return !isCommit || !names.only(word.value, "file", true);
  });
}

/** Commands that may stand beside a write: they run the project's own checks,
 * or do not take a file as a program at all. With any other, whatever it is,
 * the text could be its program (`awk -f`). */
function mayFollowWrite(words: readonly Word[], checker: number | null): boolean {
  const [program, subcommand] = words.map(({ raw }) => raw);
  return checker !== null || program === "mkdir" || program === "cd" || (program === "git" && /^(?:add|commit)$/.test(subcommand ?? "")) || runsTests(words);
}

/** A plain file of the project, that no tool reads as its settings or runs by
 * itself: a source file or a document, outside dot folders. */
function isPlainTarget(path: string): boolean {
  if (!SOURCE.test(path) && !DOCUMENT.test(path)) return false;
  const parts = path.split("/");
  if (path.startsWith("-") || parts.some((part) => /^\.(?!\.?$)/.test(part))) return false;
  const name = parts[parts.length - 1];
  return !parts.some((part) => /^(?:hooks|husky|githooks|workflows|node_modules|bin)$/i.test(part)) && !/(?:^|[.-])(?:config|conf|rc|setup|settings)(?:[.-]|$)|^(?:conftest|setup|noxfile|tasks|fabfile|gulpfile|gruntfile|jakefile|sitecustomize|index)\b/i.test(name);
}

/** The words of each of the line's commands, as the programs receive them;
 * null for a line that is not simple. For the tests, which ask real shells. */
export const simpleWords = (line: string): string[][] | null => parse(line)?.map(({ words }) => words.map(({ value }) => value)) ?? null;

/** The line without its harmless words, or null when it is not plain enough
 * to read for certain, or holds a write that is not surely one. */
export function simpleLine(line: string, rules: BaseRules): SimpleLine | null {
  if (line.length > COMMAND_CHARS) return null;
  const commands = parse(line);
  if (!commands) return null;
  const messages = messagesIn(commands, new Words(rules));
  // A construct, or a heredoc, that is no message has its own rules.
  if (commands.some(({ words, heredoc }) => words.some((word) => word.construct && !messages.words.has(word)) || (heredoc !== undefined && !messages.texts.includes(heredoc)))) return null;
  const names = new Words(rules);
  const text: string[] = [];
  const place: string[] = [];
  const written: SimpleLine["written"] = [];
  let runs = false;
  let known = false;
  const writes = commands.some(({ write }) => write);
  for (const [index, command] of commands.entries()) {
    const join = index === 0 ? "" : command.piped ? " | " : "\n";
    if (command.write) {
      const { path, append, text: body } = command.write;
      if (!isPlainTarget(path.value)) return null;
      const paths = names.folders.under(path.value);
      if (!paths) return null;
      written.push({ paths, text: body });
      for (const lines of [text, place]) lines.push(`${join}cat ${append ? ">>" : ">"} ${path.raw}`);
      known = false;
      continue;
    }
    const read = readsOnly(command, known, names);
    if (read) {
      text.push(join + read.text.join(" "));
      place.push(join + read.place.join(" "));
      known = read.known;
      continue;
    }
    runs = true;
    const words = command.words.map((word) => (messages.words.has(word) ? { ...word, value: PLACEHOLDER, raw: word.quotedAfter + PLACEHOLDER, bare: true } : word));
    const checker = startsChecker(words);
    known = (checker !== null && TEST_RUNNERS.has(words[checker].raw)) || runsTests(words);
    if (writes && !mayFollowWrite(words, checker)) return null;
    const isGit = (subcommand: string) => words[0].raw === "git" && words[1]?.raw === subcommand;
    // A checker, and `git add`, take files: their names are only names.
    const kept = checker !== null ? [words[checker].raw, ...names.kept(words.slice(checker + 1))]
      : isGit("add") ? ["git", "add", ...names.kept(words.slice(2))]
      : (isGit("merge") ? withoutBranches(words, names) : words).map((word) => word.raw);
    text.push(join + [...command.settings, ...kept].join(" "));
    place.push(join + [...command.settings, ...words.map((word) => word.raw)].join(" "));
    if (words[0].raw === "cd") names.folders.move("cd", words.slice(1).map((word) => word.value));
    // Where the rest of it is cannot be told: it is no plain line.
    if (/^(?:pushd|popd)$/.test(words[0].raw) || !names.folders.certain) return null;
  }
  return { text: text.join(""), place: place.join(""), messages: messages.texts, written, runs };
}
