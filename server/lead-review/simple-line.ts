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
// words it knows to be harmless left out, and every rule then reads that.
// What is harmless is a list too, by program, with the options each may have:
//
// - a search's pattern, unless it looks for a secret's word where secrets may
//   be;
// - a source file's name, unless the name is the secret (`secrets.py`);
// - the `exec` of `pnpm exec vitest`, for tools that check a project's code;
// - a message in quotes (`git commit -m "..."`), by the message rule of
//   fixed-text.ts, in the same safe company;
// - a text written by `cat > path <<'WORD'`, to a plain source or document.
import { isCompanion, messageWords, PLACEHOLDER, SAFE_LINE } from "./fixed-text.ts";
import { COMMAND_CHARS } from "./prompt.ts";

interface Word {
  value: string;
  /** As written, quotes too. */
  raw: string;
  bare: boolean;
}

interface Command {
  words: Word[];
  /** What joins it to the one before: a pipe, or nothing of its. */
  piped: boolean;
  /** It has a `2>&1`. */
  merges: boolean;
  /** The file `cat > path` writes. */
  write?: { path: Word; append: boolean; text: string };
}

export interface SimpleLine {
  /** The line without its harmless words, for the rules that read text. */
  text: string;
  /** The line without its search patterns, for where its paths land. */
  place: string;
  /** The messages it gives a command that only stores them. */
  messages: string[];
  /** What it writes to files. */
  written: string[];
  /** It also runs something other than a reader, such as the project's tests,
   * which could run a file it writes. */
  runs: boolean;
}

/** A word's unquoted characters: none expands, joins or ends anything. */
const BARE = /[\w\-./=:@,+%]/;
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
  /** A command must follow: after `&&` or `|`. */
  let owed = false;
  let at = 0;
  const end = (): boolean => {
    if (!words.length) return !owed;
    commands.push({ words, piped, merges, ...(write ? { write } : {}) });
    words = [];
    write = undefined;
    piped = merges = owed = false;
    return true;
  };
  while (at < line.length) {
    const ch = line[at];
    if (ch === " ") {
      at += 1;
    } else if (ch === "\n") {
      // A newline after `&&` or `|` goes on; anywhere else it ends.
      if (words.length) end();
      at += 1;
    } else if (ch === ";" || line.startsWith("&&", at) || ch === "|") {
      if (!words.length || line.startsWith("||", at) || line.startsWith("|&", at)) return null;
      end();
      if (ch !== ";") owed = true;
      piped = ch === "|";
      at += ch === "&" ? 2 : 1;
      if (line[at] === ";" || line[at] === "&") return null;
    } else if (line.startsWith("2>&1", at)) {
      if (!words.length || line[at - 1] !== " " || !/^(?:[ \n;|]|&&|$)/.test(line.slice(at + 4, at + 6))) return null;
      merges = true;
      at += 4;
    } else if (ch === ">") {
      // `cat > path <<'WORD'`, and nothing else on its line.
      if (words.length !== 1 || words[0].raw !== "cat" || line[at - 1] !== " " || piped) return null;
      const found = /^(>{1,2}) ?([\w\-./@,+]+|'[\w\-./@,+ ]+') ?<<(?:'(\w+)'|"(\w+)") *\n/.exec(line.slice(at, at + 1_000));
      if (!found) return null;
      const start = at + found[0].length;
      const closing = new RegExp(`(?:^|\\n)${found[3] ?? found[4]}(?=\\n|$)`).exec(line.slice(start));
      if (!closing || /[\0\r]/.test(line)) return null;
      write = { path: { value: found[2].replaceAll("'", ""), raw: found[2], bare: !found[2].startsWith("'") }, append: found[1] === ">>", text: line.slice(start, start + closing.index) };
      end();
      at = start + closing.index + closing[0].length;
    } else {
      const from = at;
      let value = "";
      let bare = true;
      for (; at < line.length; at++) {
        const next = line[at];
        // zsh reads `=x` at a word's start as a program's place, also after
        // quotes that hold nothing.
        if (next === "=" && value === "") return null;
        if (BARE.test(next)) value += next;
        else if (next === "'") {
          const close = line.indexOf("'", at + 1);
          if (close < 0) return null;
          value += line.slice(at + 1, close);
          bare = false;
          at = close;
        } else if (next === '"') {
          const close = line.indexOf('"', at + 1);
          if (close < 0) return null;
          const inside = line.slice(at + 1, close);
          if (READ_IN_DOUBLE.test(inside)) return null;
          value += inside;
          bare = false;
          at = close;
        } else break;
      }
      // Nothing this can start a word with, or a word of nothing safe.
      if (at === from) return null;
      const raw = line.slice(from, at);
      words.push({ value, raw, bare });
    }
  }
  if (!end() || !commands.length) return null;
  return commands.every(({ words: [program] }) => program.bare && /^[\w./@][\w\-./@+]*$/.test(program.value) && !NOT_PROGRAMS.has(program.value)) ? commands : null;
}

/** Words that are the shell's own grammar, or that change what later words
 * mean. */
const NOT_PROGRAMS = new Set(["for", "while", "until", "if", "then", "elif", "else", "fi", "case", "esac", "in", "do", "done", "function", "select", "foreach", "end", "repeat", "time", "coproc", "trap", "alias", "unalias", "exec", "eval",
  "source", ".", "command", "builtin", "noglob", "nocorrect", "hash", "enable", "disable", "set", "setopt", "unsetopt", "shopt", "emulate", "export", "declare", "typeset", "local", "readonly", "integer", "float", "unset", "let", "read", "mapfile",
  "readarray", "autoload", "zmodload", "sched", "fc", "bind", "bindkey", "complete", "env", "sudo"]);

/** The options a reader may have. `flags` stand alone; `values` take the next
 * word, or one attached; `patterns` give a search's pattern the same way. */
interface Options {
  flags: RegExp;
  values?: RegExp;
  patterns?: RegExp;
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
  patterns: /^(?:-[invrRlLcohHwxsqEFGaI]*e|--regexp)$/,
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
    patterns: /^(?:-[inlcwvFSsUoNHI]*e|--regexp)$/,
  },
  "git status": { flags: /^(?:-[sbuv]+|--(?:short|branch|porcelain(?:=v?\d)?|untracked-files(?:=\w+)?|ignored))$/ },
  "git diff": { flags: new RegExp(`^(?:${DIFF})$`) },
  "git log": { flags: new RegExp(`^(?:${DIFF}|-${NUMBER}|-n${NUMBER}|--(?:oneline|graph|all|decorate|no-merges|merges|follow|reverse|first-parent|no-decorate|abbrev-commit)|--(?:format|pretty|since|until|after|before|author|max-count|date|grep)=.*)$`), values: /^-n$/, patterns: /^(?:-[SG]|--grep)$/ },
  "git show": { flags: new RegExp(`^(?:${DIFF}|-s|--(?:oneline|no-patch)|--(?:format|pretty|date)=.*)$`) },
  "git grep": { searches: true, flags: /^(?:-[invlLchHwEFGPIo]+|-[ABC]\d+|--(?:cached|untracked|line-number|ignore-case|count|name-only|heading|break))$/, values: /^-[ABC]$/, patterns: /^-[invlLchHwEFGPIo]*e$/ },
  "git rev-parse": { flags: /^--(?:show-toplevel|show-prefix|abbrev-ref(?:=\w+)?|short(?:=\d+)?|verify|is-inside-work-tree|git-dir|git-common-dir|quiet)$/ },
  "git branch": { flags: /^(?:-[arv]+|--(?:show-current|list|all|remotes|merged|no-merged|format=.*|sort=.*))$/, words: "none" },
};

/** Tools that check a project's own code. Each runs the project's tests or
 * its own rules over files; none takes a command, or text to run, among its
 * words. So `exec` before one is only how it is started. */
const CHECKERS = new Set(["vitest", "jest", "mocha", "ava", "tsc", "vue-tsc", "eslint", "oxlint", "prettier", "biome", "stylelint"]);

/** Secret words and money words of the rules a topic may trip. */
const SECRET_WORD = /pass(?:word|wd|phrase|code)|secrets?|tokens?|api[_-]?keys?|credentials?|private[_-]?keys?|access[_-]?keys?|bearer|cookies?|\benv\b|auth(?:orization)?\b|id_[rd]sa|ed25519|keychain|netrc|npmrc|\.pem|\.key\b|\.aws|\.ssh/i;
const SECRET_PART = /^(?:pass(?:word|wd|phrase|code)?s?|secrets?|tokens?|api|keys?|apikeys?|credentials?|creds?|private|access|client|cookies?|env|config|settings|prod|production|local|dev|staging|default|my|the|\d*)$/i;
const SOURCE = /\.(?:[cm]?[jt]sx?|vue|svelte|py|rb|go|rs|java|kts?|swift|cc?|cpp|hh?|hpp|cs|php|css|scss|html)$/i;
const DOCUMENT = /\.(?:md|txt|rst)$/i;

/** A source file by its name, whose folders and name are not a secret's own:
 * `src/token.test.ts` is, `secrets.py` and `secrets/prod.ts` are not. */
function isSource(path: string): boolean {
  if (!SOURCE.test(path)) return false;
  const parts = path.split("/");
  const name = parts.pop()!.replace(SOURCE, "");
  if (parts.some((part) => (SECRET_WORD.test(part) && part !== ".") || (part.startsWith(".") && !/^\.\.?$/.test(part))) || name.startsWith(".")) return false;
  const pieces = name.split(/[-_.]|(?<=[a-z\d])(?=[A-Z])/).filter(Boolean);
  return !SECRET_WORD.test(name) || pieces.some((piece) => !SECRET_PART.test(piece));
}

/** A path with no secret's word: for these the money words say only what a
 * project is about. */
const isPlainPath = (path: string) => !SECRET_WORD.test(path) && !path.split("/").some((part) => /^\.(?!\.?$)/.test(part));

interface Read {
  /** Of its words, those the text rules still read. */
  text: string[];
  /** As written, without its pattern. */
  place: string[];
  /** Every file it reads is a source file, and it names one. */
  sources: boolean;
}

/** A path among a reader's words: left out of the text when only a name. */
const keepPath = (word: Word): string[] => {
  // `HEAD:src/a.ts`: git's name for a file at a commit.
  const path = word.value.replace(/^[\w./@-]+:(?=.)/, "");
  return isSource(path) || isPlainPath(path) ? [] : [word.raw];
};

/** A command that only prints what it reads, or null. */
function readsOnly(command: Command, before: Read | null): Read | null {
  if (command.write) return null;
  const [program, ...rest] = command.words;
  let name = program.value;
  let words = rest;
  const place = [program.raw];
  const text = [program.raw];
  if (name === "git") {
    while (words[0] && (words[0].value === "--no-pager" || words[0].value === "-C")) {
      const taken = words.splice(0, words[0].value === "-C" ? 2 : 1);
      place.push(...taken.map((word) => word.raw));
      if (taken[1]) text.push("-C", taken[1].raw);
    }
    if (!words[0]?.bare) return null;
    name = `git ${words[0].value}`;
    place.push(words[0].raw);
    text.push(words[0].raw);
    words = words.slice(1);
  }
  if (name === "sed") return readsLines(words, place, text);
  if (name === "find") return finds(words, place, text);
  const reader = Object.hasOwn(READERS, name) ? READERS[name] : undefined;
  if (!reader) return null;
  const files: Word[] = [];
  const patterns: string[] = [];
  const only: string[] = [];
  let optionsEnd = false;
  for (let at = 0; at < words.length; at++) {
    const word = words[at];
    if (!optionsEnd && word.value === "--") {
      optionsEnd = true;
      place.push("--");
    } else if (!optionsEnd && word.value.startsWith("-") && word.value !== "-") {
      if (reader.patterns?.test(word.value)) {
        if (!words[at += 1]) return null;
        patterns.push(words[at].value);
        continue;
      }
      if (reader.flags.test(word.value)) {
        place.push(word.raw);
        only.push(...(/^(?:--(?:include|glob|type)=|-[gt])(.+)$/.exec(word.value)?.slice(1) ?? []));
        continue;
      }
      if (!reader.values?.test(word.value) || !words[at + 1]) return null;
      place.push(word.raw, words[at + 1].raw);
      if (/^(?:--(?:include|glob|type)|-\w*[gt])$/.test(word.value)) only.push(words[at + 1].value);
      at += 1;
    } else files.push(word);
  }
  if (reader.words === "none" && files.length) return null;
  if (reader.searches && !patterns.length) {
    const pattern = files.shift();
    if (!pattern) return null;
    patterns.push(pattern.value);
  }
  const limited = only.length > 0 && only.every((glob) => SOURCE.test(glob) || /^(?:ts|js|py|rust|go|java|css|html|swift|ruby|cpp|c)$/.test(glob));
  const sources = files.length ? files.every((word) => isSource(word.value)) : command.piped && before !== null && before.sources;
  // "pass" is what tests do, in what a pipe brings; in a file it may be the
  // start of a password's name.
  const secret = (pattern: string) => SECRET_WORD.test(pattern) || (/pass/i.test(pattern) && (files.length > 0 || !command.piped));
  if (reader.searches && patterns.some(secret) && !sources && !limited) return null;
  return { text: [...text, ...files.flatMap(keepPath)], place: [...place, ...files.map((word) => word.raw)], sources };
}

/** `sed -n '5,20p' file`, in exactly that form. */
function readsLines(words: readonly Word[], place: string[], text: string[]): Read | null {
  const [quiet, lines, ...files] = words;
  if (quiet?.raw !== "-n" || !/^\d+(?:,(?:\d+|\$))?p$/.test(lines?.value ?? "") || files.some((word) => word.value.startsWith("-"))) return null;
  return { text: [...text, ...files.flatMap(keepPath)], place: [...place, "-n", ...files.map((word) => word.raw)], sources: files.length > 0 && files.every((word) => isSource(word.value)) };
}

/** `find` with only tests that select. */
function finds(words: readonly Word[], place: string[], text: string[]): Read | null {
  const from = words.findIndex((word) => word.value.startsWith("-"));
  const folders = from < 0 ? words : words.slice(0, from);
  const tests = from < 0 ? [] : words.slice(from);
  const kept = folders.flatMap(keepPath);
  for (let at = 0; at < tests.length; at++) {
    if (/^-(?:o|a|not|print)$/.test(tests[at].value)) continue;
    if (!/^-(?:i?name|i?path|type|maxdepth|mindepth|newer)$/.test(tests[at].value) || !tests[at + 1]) return null;
    kept.push(...keepPath(tests[at += 1]));
  }
  return { text: [...text, ...kept], place: [...place, ...words.map((word) => word.raw)], sources: false };
}

/** `pnpm exec vitest run a.test.ts`, `npx tsc`, `vitest run`: the words
 * before the checker, and how many of them there are; or null. */
function startsChecker(words: readonly Word[]): number | null {
  const plain = words.map((word) => (word.bare ? word.value : ""));
  if (CHECKERS.has(plain[0])) return 0;
  const at = /^(?:npm|pnpm|yarn)$/.test(plain[0]) && plain[1] === "exec" ? (plain[2] === "--" ? 3 : 2) : plain[0] === "npx" ? 1 : 0;
  return at > 0 && CHECKERS.has(plain[at]) ? at : null;
}

/** The words of the line that are messages, or none: by the message rule of
 * fixed-text.ts, whose one table and one idea of safe company this uses. Each
 * is a whole quoted text, as the next word or attached with `=`. */
function messagesIn(commands: readonly Command[]): Set<Word> {
  const none = new Set<Word>();
  const found = new Set<Word>();
  let storing = 0;
  const outside: string[] = [];
  for (const command of commands) {
    if (command.piped || command.merges || command.write) return none;
    const read = command.words.map(({ value }) => ({ passed: value, glob: false, before: null }));
    const quoted = [...(messageWords(read) ?? [])].map((index) => command.words[index]).filter((word) => word && /^(?:--[a-z]+=)?(?:'[^']*'|"[^"]*")$/.test(word.raw));
    if (quoted.length) storing += 1;
    else if (!isCompanion(read)) return none;
    for (const word of quoted) found.add(word);
    outside.push(command.words.map((word) => (found.has(word) ? PLACEHOLDER : word.raw)).join(" "));
  }
  return storing === 1 && SAFE_LINE.test(outside.join("\n")) ? found : none;
}

/** Commands that may stand beside a write: they run the project's own checks,
 * or do not take a file as a program at all. With any other, whatever it is,
 * the text could be its program (`awk -f`). */
function mayFollowWrite(words: readonly Word[], checker: number | null): boolean {
  const [program, subcommand] = words.map(({ raw }) => raw);
  return checker !== null || program === "mkdir" || program === "cd" || (program === "git" && /^(?:add|commit)$/.test(subcommand ?? "")) || (/^(?:npm|pnpm|yarn)$/.test(program) && /^(?:test|t)$/.test(subcommand ?? ""));
}

/** A plain file of the project, that no tool reads as its settings or runs by
 * itself: a source file or a document, outside dot folders. */
function isPlainTarget(path: string): boolean {
  if (!isSource(path) && !(DOCUMENT.test(path) && isPlainPath(path))) return false;
  const parts = path.split("/");
  const name = parts[parts.length - 1];
  return !parts.some((part) => /^(?:hooks|husky|githooks|workflows|node_modules|bin)$/i.test(part)) && !/(?:^|[.-])(?:config|conf|rc|setup|settings)(?:[.-]|$)|^(?:conftest|setup|noxfile|tasks|fabfile|gulpfile|gruntfile|jakefile|sitecustomize|index)\b/i.test(name);
}

/** The words of each of the line's commands, as the programs receive them;
 * null for a line that is not simple. For the tests, which ask real shells. */
export const simpleWords = (line: string): string[][] | null => parse(line)?.map(({ words }) => words.map(({ value }) => value)) ?? null;

/** The line without its harmless words, or null when it is not plain enough
 * to read for certain, or holds a write that is not surely one. */
export function simpleLine(line: string): SimpleLine | null {
  if (line.length > COMMAND_CHARS) return null;
  const commands = parse(line);
  if (!commands) return null;
  const messages = messagesIn(commands);
  const text: string[] = [];
  const place: string[] = [];
  const written: string[] = [];
  let runs = false;
  let before: Read | null = null;
  const writes = commands.some(({ write }) => write);
  for (const [index, command] of commands.entries()) {
    const join = index === 0 ? "" : command.piped ? " | " : "\n";
    if (command.write) {
      const { path, append, text: body } = command.write;
      if (!isPlainTarget(path.value)) return null;
      written.push(body);
      text.push(`${join}cat ${append ? ">>" : ">"} ${keepPath(path)[0] ?? "a.ts"}`);
      place.push(`${join}cat ${append ? ">>" : ">"} ${path.raw}`);
      before = null;
      continue;
    }
    const read: Read | null = readsOnly(command, before);
    before = read;
    if (read) {
      text.push(join + read.text.join(" "));
      place.push(join + read.place.join(" "));
      continue;
    }
    runs = true;
    const words = command.words.map((word) => (messages.has(word) ? { value: PLACEHOLDER, raw: word.raw.replace(/(?:'[^']*'|"[^"]*")$/, PLACEHOLDER), bare: true } : word));
    const checker = startsChecker(words);
    if (writes && !mayFollowWrite(words, checker)) return null;
    const adds = words[0].raw === "git" && words[1]?.raw === "add";
    // A checker, and `git add`, take files: their names are only names.
    const kept = checker !== null ? [words[checker].raw, ...words.slice(checker + 1).filter((word) => !isSource(word.value)).map((word) => word.raw)]
      : adds ? words.filter((word) => !isSource(word.value)).map((word) => word.raw)
      : words.map((word) => word.raw);
    text.push(join + kept.join(" "));
    place.push(join + words.map((word) => word.raw).join(" "));
  }
  return { text: text.join(""), place: place.join(""), messages: [...messages].map(({ value }) => value), written, runs };
}
