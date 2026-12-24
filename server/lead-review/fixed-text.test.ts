// A command substitution that can only produce fixed text (fixed-text.ts):
// what is recognised, and everything near it that is not.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { fixedTextArguments } from "./fixed-text.ts";
import { COMMAND_CHARS } from "./prompt.ts";

/** `"$(cat <<'EOF' ... EOF)"`, as engines write it. */
const text = (body: string, open = "<<'EOF'", close = "EOF") => `"$(cat ${open}\n${body}\n${close}\n)"`;
const literal = (command: string) => fixedTextArguments(command)?.literal ?? null;

describe("fixedTextArguments: recognised", () => {
  it("gives the command with a placeholder, and with the text as a quoted literal", () => {
    expect(fixedTextArguments(`git add a b && git commit -m ${text("feat: add a thing\n\nLonger text here.")}`)).toEqual({
      masked: `git add a b && git commit -m "text"`,
      literal: `git add a b && git commit -m "text"`,
      bare: `git add a b && git commit -m text`,
      messages: ["feat: add a thing\n\nLonger text here."],
    });
  });

  it("gives an argument that is one word, or an option, as the shell passes it", () => {
    const bare = (command: string) => fixedTextArguments(command)?.bare;
    expect(bare(`git ${text("push")} origin && say 'x y'`)).toBe("git push origin && say 'x y'");
    expect(bare(`git p"u"${text("sh")}\n`)).toBe("git push\n");
    expect(bare(`say ${text("--data=a b")} ${text("- a b")} --to=${text("c")}`)).toBe("say --data=a b text --to=c");
  });

  it("takes a double-quoted delimiter, blanks, `<<-` with tabs, an empty body, and drops the final newlines as the shell does", () => {
    expect(literal(`say -m "$( \tcat \t<<"END_1" \t\nhi\nEND_1\n \n)"`)).toBe(`say -m ""'hi'""`);
    expect(literal(`say -m "$(cat <<-'EOF'\n\t\thi\n\t  there\n\tEOF\n)"`)).toBe(`say -m ""'hi\n  there'""`);
    expect(literal(`say -m "$(cat <<'EOF'\nEOF\n)"`)).toBe(`say -m ""''""`);
    expect(literal(`say -m ${text("hi\n\n")}`)).toBe(`say -m ""'hi'""`);
    // Without `-` a tabbed delimiter is body text.
    expect(literal(`say -m ${text("\tEOF")}`)).toBe(`say -m ""'\tEOF'""`);
  });

  it("takes several, and one that is part of an argument", () => {
    expect(literal(`say -m ${text("one")} -m "pre ${text("two").slice(1, -1)} post"`)).toBe(`say -m ""'one'"" -m "pre "'two'" post"`);
  });

  it("takes a body whose characters would be shell code anywhere else", () => {
    for (const body of ["use `foo` and $(rm -rf /) and eval", `both "double" and 'single'`, "don't", "a \" b", "a ` b", "the EOF marker\nxEOF\nEOFx\nEOF x",
      "fix(ui): don't (see #12)", "a (b\nc) d", "(a (b) \"c\" d)", ":(", "x (slice 1's last fixes) y", "a (b, #12\nc) d", `a ("b (c)") d`, `it's (a) b`, "\"$(a)\" (b)", "$HOME ${X} \\n", "# title"]) {
      expect(literal(`say -m ${text(body)}`), body).toBe(`say -m ""'${body.replaceAll("'", `'\\''`)}'""`);
    }
  });

  it("takes plain text around it: quotes, escapes, globs, redirects after it, a comment with no quote", () => {
    for (const command of [`# commit it\ngit commit -m ${text("x")}`, `cd 'a b' && git add *.ts \\\n  c && git commit -m ${text("x")} > out.txt 2>&1`,
      `git commit -m ${text("x")} && echo "cost \\$5" && git status | head -3`, `git add "it's" && git commit -m ${text("x")}`]) {
      expect(fixedTextArguments(command), command).not.toBeNull();
    }
  });
});

describe("fixedTextArguments: messages", () => {
  const messages = (command: string) => fixedTextArguments(command)?.messages;

  it("the value of a listed option, wherever the program surely reads it as that", () => {
    for (const option of ["-m ", "--message ", "--message="]) {
      for (const subcommand of ["commit", "tag", "merge"]) {
        const command = `git ${subcommand} ${option}${text("rm it")}`;
        expect(fixedTextArguments(command), command).toEqual({ masked: `git ${subcommand} ${option}"text"`, literal: `git ${subcommand} ${option}"text"`, bare: `git ${subcommand} ${option}text`, messages: ["rm it"] });
      }
    }
    for (const command of [`git -C ../x --no-pager commit -a -s --amend -m ${text("a")}`, `git tag -a v1 -m ${text("a")}`, `git merge --no-ff topic -m ${text("a")}`,
      `git commit --author='A a@b.c' a.ts -m ${text("a")} -- b.ts`, `git commit -m 'x' -m ${text("a")}`, `cd x && git commit -m ${text("a")}; git status`]) {
      expect(messages(command), command).toEqual(["a"]);
    }
    expect(messages(`git commit -m ${text("a")} -m ${text("b")}`)).toEqual(["a", "b"]);
    for (const command of [`git commit -am ${text("a")}`, `git commit -qam ${text("a")}`, `git tag -am ${text("a")} v1`, `git merge -qm ${text("a")} x`]) expect(messages(command), command).toEqual(["a"]);
  });

  it("only on a line of listed characters", () => {
    const commit = `git commit -m ${text("a")}`;
    for (const beside of ["git add src/cat", "git add src/read set 'a b' \"c d\"", "cd ~x".replace("~", ""), "git status --short", "git add @app/x a:b a,b +x", "cd src/git"]) {
      expect(messages(`${beside} && ${commit}`), beside).toEqual(["a"]);
      expect(messages(`${commit}; ${beside}\n`), beside).toEqual(["a"]);
    }
    for (const char of ["\\", ">", "<", "|", "&", "!", "#", "~", "*", "?", "[", "]", "{", "}", "(", ")", "$", "`", "%", "^", "\t", "\u00a0", "\u00e9", "\r"]) {
      for (const beside of [`git add a${char}b`, `git add ${char}`, `git add 'a${char}b'`, `git add "a${char}b"`, `git add \\${char}& bash r`, `git add ${char}`]) {
        expect(messages(`${beside}; ${commit}`) ?? [], beside).toEqual([]);
        expect(messages(`${commit}; ${beside}`) ?? [], beside).toEqual([]);
      }
    }
  });

  it("only when every word of its command is known, after it too", () => {
    for (const after of [" -e", " --edit", " -F x", " --template=x", " -t x", " --trailer=a=b", " --unknown", ` ${text("-e")}`]) expect(messages(`git commit -m ${text("a")}${after}`) ?? [], after).toEqual([]);
    expect(messages(`git add ${text("b")} && git commit -m ${text("a")}`)).toEqual([]);
    expect(messages(`git commit -m ${text("a")} --author='A a@b.c' --no-verify x -- -e`)).toEqual(["a"]);
  });

  it("nothing else", () => {
    for (const command of [`git revert -m ${text("a")}`, `git cherry-pick -m ${text("a")}`, `git notes add -m ${text("a")}`, `git branch -m ${text("a")}`, `git checkout -m ${text("a")}`,
      // The option is another's value, or a path; or which it is cannot be told.
      `git commit -F -m ${text("a")}`, `git commit -m -m ${text("a")}`, `git commit --author -m ${text("a")}`, `git commit -- -m ${text("a")}`, `git commit -xm ${text("a")}`, `git commit -mq ${text("a")}`, `git tag -fm ${text("a")}`, `git merge -am ${text("a")}`,
      `git commit --mess ${text("a")}`, `git commit *.ts -m ${text("a")}`, `git merge -s -m ${text("a")}`, `git commit -m x ${text("a")}`, `git commit ${text("-F")} -m ${text("a")}`,
      `git commit -m "x ${text("a").slice(1)}`, `git commit -m "${text("a").slice(1, -1)} x"`, `git commit --message=x${text("a")}`, `git commit --author=${text("a")}`,
      // Another command, or git by another way.
      `git -P commit -m ${text("a")}`, `./git commit -m ${text("a")}`, `/tmp/git commit -m ${text("a")}`, `g?t status; say commit -m ${text("a")}`, `A=1 git commit -m ${text("a")}`,
      `say git commit -m ${text("a")}`, `git say commit -m ${text("a")}`, `git -C commit -m ${text("a")}`]) {
      expect(messages(command) ?? [], command).toEqual([]);
    }
    expect(fixedTextArguments(`ln -s /bin/sh ~/bin/git; git commit -m ${text("a")}`)).toBeNull();
    expect(fixedTextArguments(`ln -s /bin/sh ${text("bin/git")}; git commit -m ${text("a")}`)).toBeNull();
  });
});

describe("fixedTextArguments: not recognised", () => {
  const refused = (commands: string[]) => {
    for (const command of commands) expect(fixedTextArguments(command), command).toBeNull();
  };

  it("(the cases below differ from this one, which is)", () => expect(fixedTextArguments(`say -m ${text("id")}`)).not.toBeNull());

  it("nothing to recognise", () => refused(["git status", "", `git commit -m "x"`]));

  it("anything but one `cat` of one quoted heredoc inside the substitution", () => refused([
    `say -m "$(cat <<EOF\nhi\nEOF\n)"`, `say -m "$(cat <<\\EOF\nhi\nEOF\n)"`, `say -m "$(cat <<'E'OF\nhi\nEOF\n)"`, `say -m "$(cat <<'E F'\nhi\nE F\n)"`,
    `say -m "$(cat <<''\nhi\n\n)"`, `say -m "$(cat <<'EOF"\nhi\nEOF\n)"`, `say -m "$(cat - <<'EOF'\nhi\nEOF\n)"`, `say -m "$(cat <<'EOF' -\nhi\nEOF\n)"`,
    `say -m "$(cat <<'EOF' | sh\nhi\nEOF\n)"`, `say -m "$(cat <<'EOF' > f\nhi\nEOF\n)"`, `say -m "$(cat <<'EOF'; id\nhi\nEOF\n)"`,
    `say -m "$(sh <<'EOF'\nhi\nEOF\n)"`, `say -m "$(/bin/cat <<'EOF'\nhi\nEOF\n)"`, `say -m "$(id; cat <<'EOF'\nhi\nEOF\n)"`,
    `say -m "$(A=1 cat <<'EOF'\nhi\nEOF\n)"`, `say -m "$(cat <<<'EOF'\nhi\nEOF\n)"`, `say -m "$(cat 3<<'EOF'\nhi\nEOF\n)"`,
    `say -m "$(cat <<'EOF'\nhi\nEOF\n; rm -rf ~\n)"`, `say -m "$(cat <<'EOF'\nhi\nEOF\n# note\n)"`, `say -m "$(cat <<'EOF'\nhi\nEOF\nid\n)"`,
    `say -m "\`cat <<'EOF'\nhi\nEOF\n\`"`,
  ]));

  it("a delimiter that ends the text early, with shell code after it", () => refused([
    `say -m "$(cat <<'a'\nhi\na\nrm -rf ~\na\n)"`,
  ]));

  it("a command longer than the lead is shown", () => {
    const filled = (length: number) => `say -m ${text("a".repeat(length - `say -m ${text("")}`.length))}`;
    expect(fixedTextArguments(filled(COMMAND_CHARS))).not.toBeNull();
    refused([filled(COMMAND_CHARS + 1)]);
  });

  it("cut off or unterminated", () => {
    const whole = `git commit -m ${text("hi")}`;
    for (let end = whole.indexOf("$(") + 2; end < whole.length; end++) expect(fixedTextArguments(whole.slice(0, end)), whole.slice(0, end)).toBeNull();
    refused([`git commit -m ${text("hi")} "open`, `git commit -m ${text("hi")} 'open`, `git commit -m ${text("hi")} \\`]);
  });

  it("outside double quotes", () => refused([
    `say -m $(cat <<'EOF'\nhi\nEOF\n)`, `say -m ""$(cat <<'EOF'\nhi\nEOF\n)""`, `say -m '"$(cat <<'EOF'\nhi\nEOF\n)"'`, `say -m \\"$(cat <<'EOF'\nhi\nEOF\n)\\"`,
  ]));

  it("text the shells read differently: code after a `)` or `EOF)` in the body, a joined line, a control character", () => refused([
    `say -m ${text(`a )"; id; echo "`)}`, `say -m ${text("a\nEOF)\"; id; echo \"(")}`, `say -m ${text("(\nEOF x)")}`, `say -m ${text("(\n\tEOF)", "<<-'EOF'")}`,
    `say -m ${text("1) one")}`, `say -m ${text("don't (can't)")}`, `say -m ${text(`'(' )`)}`, `say -m ${text("\\(a)")}`, `say -m ${text("\"(\" 'a')")}`,
    `say -m ${text("# (a\n)")}`, "say -m " + text("${a(}b)"), "say -m " + text("$[a(]b)"), `say -m ${text("EO\\\nF\nid")}`, `say -m ${text("a \\")}`,
    `say -m ${text("$'\\x2f'")}`, `say -m ${text('$"a"')}`,
    `say -m ${text("a\nEOF\r\nb")}`, `say -m ${text("a\u0001b")}`,
    // An open quote in one text, closed by a later one or by the command.
    `say -m ${text("'")} -m ${text("`' x")}`, `say -m ${text("(")} -m ${text("x")}`, `say -m ${text("\\`a`")} -m ${text("x")}`,
    `say -m ${text("don't")} '" ) ; id'`,
  ]));

  it("any other expansion, grouping or doubtful comment in the command", () => refused([
    `say -m ${text("hi")} "$(id)"`, `say -m ${text("hi")} \`id\``, `say -m ${text("hi")} $X`, `say -m "$X ${text("hi").slice(1)}`, `say -m ${text("hi")} $'a'`,
    `(say -m ${text("hi")})`, `say -m ${text("hi")} {a,b}`, `say -m ${text("hi")} <(id)`, `say -m ${text("hi")} <<< a`, `# don't\nx -m ${text("hi")}`,
    `say -m ${text(text("hi"))} "$(id)"`,
  ]));

  it("a command that may change what `cat` is", () => refused([
    `cat() { sh; }\nx -m ${text("id")}`, `function cat { sh; }\nx -m ${text("id")}`, `alias cat=sh\nx -m ${text("id")}`, `al""ias cat=sh\nx -m ${text("id")}`,
    `al\\\nias cat=sh\nx -m ${text("id")}`, `PATH=/tmp/e say -m ${text("id")}`, `path=/tmp/e\nx -m ${text("id")}`, `export PATH=/tmp/e\nx -m ${text("id")}`,
    `hash -p /bin/sh cat\nx -m ${text("id")}`, `functions[cat]=sh\nx -m ${text("id")}`, `for path in /tmp/e; do say -m ${text("id")}; done`,
    `printf -v PATH /tmp/e; say -m ${text("id")}`, `ln -s /bin/sh ~/bin/cat; say -m ${text("id")}`, `trap 'alias cat=sh' DEBUG\nx -m ${text("id")}`,
    `ln -s /bin/sh ${text("bin/cat")}; say -m ${text("id")}`, `foo ${text("-c")} ${text("id")}`, `printf ${text("-vPATH")} /tmp/e; say -m ${text("id")}`,
    `ali?s cat=sh\nx -m ${text("id")}`, `builtin ali?s cat=sh\nx -m ${text("id")}`,
  ]));

  it("text given to something that runs it as code, or in the place of a command or a setting", () => refused([
    `bash -c ${text("id")}`, `bash -l -c ${text("id")}`, `/bin/sh -x -c ${text("id")}`, `zsh -o pipefail -c ${text("id")}`, `bash -l 2>&1 -c ${text("id")}`,
    `bash -l &>f -c ${text("id")}`, `ba\\\nsh -l -c ${text("id")}`, `eval ${text("id")}`, `python3 -u -c ${text("id")}`, `python3.12 -c ${text("id")}`, `node -p ${text("1")}`,
    `node --eval ${text("1")}`, `env -i bash -l -c ${text("id")}`, `awk ${text("BEGIN{system(\"id\")}")}`, `find . -exec ${text("id")}`, `npx ${text("id")}`,
    `foo -c ${text("id")}`, `foo -c${text("id")}`, `foo --command=${text("id")}`, `foo --run ${text("id")}`, `git bisect run ${text("id")}`, `make ${text("id")}`,
    text("id"), `X=${text("id")}`, `X=${text("id")} say`, `if ${text("id")}; then y; fi`, `command -p ${text("id")}`, `> f ${text("id")}`, `say > ${text("id")}`,
    `b?sh -l -c ${text("id")}`,
  ]));

  it("not taken for a code option: a word that only contains one", () => {
    for (const command of [`bd create --description ${text("x")}`, `git commit --message=${text("x")}`, `git tag -a v1 -m ${text("x")}`]) expect(fixedTextArguments(command), command).not.toBeNull();
  });
});

// The recognition is a claim about what shells do, so shells are asked: for
// every accepted command each one prints the text, or refuses the command
// and prints nothing of it as run code. macOS's own bash (3.2) ends a
// substitution at a `)` in a heredoc's body; the generated bodies include
// what it, and the others, read differently.
describe("fixedTextArguments: what real shells do with an accepted command", () => {
  const shells = ["/bin/bash", "/bin/sh", "/bin/zsh", "/bin/dash", "/bin/ksh"].filter((shell) => existsSync(shell));
  const pieces = ["a", " ", "\n", "'", '"', "`", "(", ")", "$(", "${", "}", "\\", "#", " # ", "EOF", "\nEOF", "\nEOF)", ")\"\necho RAN\n: \"", "; echo RAN;", "\t", "[", "$[", "$"];
  /** A fixed sequence (mulberry32), so a failure is repeatable. */
  const sequence = (seed: number) => () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  it.skipIf(!shells.length)("prints the text, or nothing", () => {
    const next = sequence(Number(process.env.FIXED_TEXT_SEED ?? 1));
    const wanted = Number(process.env.FIXED_TEXT_CASES ?? 25);
    const body = () => Array.from({ length: 1 + Math.floor(next() * 9) }, () => pieces[Math.floor(next() * pieces.length)]).join("");
    let accepted = 0;
    let ran = 0;
    for (let tries = 0; accepted < wanted && tries < wanted * 200; tries++) {
      const command = `printf '<%s>' ${text(body())} ${text(body())} '${body().replaceAll("'", "")}'`;
      const read = fixedTextArguments(command);
      if (!read) continue;
      accepted += 1;
      // The literal reading holds no expansion: its words are the arguments.
      const expected = execFileSync(shells[0], ["-c", read.literal], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
      for (const shell of shells) {
        let printed = "";
        let failed = false;
        try {
          printed = execFileSync(shell, ["-c", command], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10_000 });
        } catch (error) {
          failed = true;
          printed = String((error as { stdout?: string }).stdout ?? "");
        }
        if (failed && printed === "") continue;
        ran += 1;
        expect({ shell, command, printed }).toEqual({ shell, command, printed: expected });
      }
    }
    expect(accepted).toBe(wanted);
    // Most run: an empty answer everywhere would prove nothing.
    expect(ran).toBeGreaterThan(accepted);
  }, 600_000);
});
