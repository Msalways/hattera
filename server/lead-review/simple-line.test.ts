// Lines read for certain (simple-line.ts): what is taken, what is not, and
// that real shells agree with every word.
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { temp } from "../testing/workspace-fixture.ts";
import { simpleLine as read, simpleWords, type BaseRules } from "./simple-line.ts";

/** Rules enough to show how the reader asks them; the real ones are
 * hard-stops.ts's, and its tests go through both. */
const rules: BaseRules = {
  other: (word) => /\.env\b|\.aws|\.p12|\/etc\//.test(word),
  secret: (word) => /\b(?:pass(?:word)?|secrets?|tokens?|credentials?)\b/i.test(word),
  inside: (path) => !path.startsWith("/") && !path.split("/").includes(".."),
  folder: (path) => ["src", "."].includes(path),
};
const simpleLine = (line: string) => read(line, rules);

const text = (line: string) => simpleLine(line)?.text ?? null;

describe("the lines it takes", () => {
  it("reads words, quotes, joins and `2>&1`", () => {
    expect(simpleWords("cd a && npm test 2>&1 | tail -5; git status\nls 'a b' \"c d\"")).toEqual([["cd", "a"], ["npm", "test"], ["tail", "-5"], ["git", "status"], ["ls", "a b", "c d"]]);
    expect(simpleWords(`grep "a\\|b\\.c$" 'x$y \`z\` \\' "ℹ é\nn"a'b'`)).toEqual([["grep", "a\\|b\\.c$", "x$y `z` \\", "ℹ é\nnab"]]);
    expect(simpleWords("ls a &&\n ls b |\n wc\n\n")).toEqual([["ls", "a"], ["ls", "b"], ["wc"]]);
  });

  it("takes nothing it would have to understand", () => {
    for (const line of ["ls $X", "ls \"$X\"", "ls \"a$b\"", "ls `x`", "ls \"`x`\"", "ls $(x)", "ls a\\ b", "ls \"a\\\"b\"", "ls \"a\\\\b\"", "ls \"a\\$\"", "ls \"a\\\nb\"", "ls \"a!b\"", "ls *.ts", "ls a?", "ls [a]", "ls {a,b}", "ls ~", "ls # a", "ls #a", "ls & x", "ls |& x", "ls ||| x", "ls ||", "ls ;; x", "ls &",
      "(ls)", "ls > a", "ls >> a", "ls < a", "ls 2> a", "ls 2>&1x", "ls a2>&1", "ls <<E", "! ls", "A=b ls", "A=(b)", "ls\u00a0a", "ls a\u00a0", "ls\ta", "ls\ra", "ls\u3000#", "ls é", "=ls", "ls =a", "ls \"\"=a", "ls ''=a", "ls $'a'", "ls 'a", "ls \"a", "", "&& ls", "ls &&", "ls |", "; ls", "ls\\\n a", "'ls' a", "\"ls\" a",
      "for f in a", "if ls", "while ls", "case a", "do ls", "then ls", "function f", "time ls", "coproc ls", "trap 'x' EXIT", "alias ls=x", "exec ls", "eval ls", "source a", ". a", "set -e", "export A", "env ls", "command ls", "builtin ls", "- ls", "% ls"]) {
      expect(simpleLine(line), line).toBeNull();
    }
  });
});

describe("what it leaves out", () => {
  it("a search's pattern, a source file's name, a checker's exec", () => {
    for (const [line, left] of [["grep -rn -i 'refund' src", "grep"], ["grep -rn 'refund' src/token", "grep src/token"], ["cat src/token.test.ts a.md", "cat"], ["cat a || ls b", "cat\nls"], ["cat a 2>/dev/null; ls >/dev/null 2>&1", "cat\nls"], ["git diff HEAD~1 -- a.ts", "git diff"], ["sed -n '1,50p;60p' a", "sed"], ["TZ=UTC npm test | grep pass", "TZ=UTC npm test | grep"], ["git merge --no-ff topic/refund-2 -s refund", "git merge --no-ff -s refund"], ["pnpm exec vitest run src/billing.test.ts", "vitest"], ["npm exec -- tsc --noEmit", "tsc --noEmit"], ["npx eslint --rulesdir /etc/x a.ts", "eslint --rulesdir /etc/x"], ["npx eslint src/token-store.ts", "eslint"],
      ["git log --oneline -5 --grep 'token' -- src/a.ts", "git log"], ["git show HEAD:src/token.test.ts", "git show"], ["sed -n '1,20p' src/token.test.ts", "sed"], ["find src -name 'refund*.ts' -type f", "find"], ["npm test 2>&1 | grep -E \"^# (tests|pass|fail)\"", "npm test | grep"], ["git grep -c '^test(' -- test", "git grep"],
      ["grep '^<<<<<<<' a.ts", "grep"], ["git add src/token.test.ts b.p12", "git add b.p12"]]) {
      expect(text(line), line).toBe(left);
    }
  });

  it("nothing of a program that is not listed, or has an option that is not", () => {
    for (const line of ["awk 'refund' a", "sed 's/refund/x/' a", "sed '1r refund' a.ts", "sed -n '1r refund' a.ts", "sed -n -f refund a", "grep -f refund a", "grep -frefund a", "rg --pre refund a", "rg --files refund", "git log --output=refund", "git diff --ext-diff refund", "git grep -Orefund a", "git branch refund",
      "find refund -exec x", "find refund -delete", "find refund -fprint x", "sort refund", "npm run cli -- refund 500", "npm test -- refund", "bun exec 'refund'", "npx refund", "pnpm exec tsx refund.ts", "pnpm -r exec vitest refund", "pnpm dlx vitest refund", "node refund.ts", "./grep refund a", "xargs wc refund", "tail -f refund", "ls --hyperlink refund"]) {
      expect(text(line), line).toContain("refund");
    }
  });

  it("nothing that is a secret's own, and no search for one where one may be", () => {
    for (const [line, kept] of [["cat secrets.py", "secrets.py"], ["cat src/token.ts", "src/token.ts"], ["cat credentials.md", "credentials.md"], ["cat config/secrets.rb", "config/secrets.rb"], ["cat secrets/prod.ts", "secrets/prod.ts"], ["cat .env.ts", ".env.ts"], ["cat .aws/a.ts", ".aws/a.ts"], ["git show 'HEAD:my secrets.json'", "secrets.json"],
      ["grep password config.yml", "password"], ["grep -i 'pass.*=' config.yml", "pass.*="], ["grep -rn token src", "token"], ["rg token", "token"], ["git grep token", "token"], ["git log -p -S password", "password"], ["git log --grep=password", "password"], ["rg password -g '!*.ts'", "password"], ["rg password config.yml -g '*.ts'", "password"], ["git grep password ':!*.ts'", "password"], ["cat config.yml | grep pass", "pass"],
      ["cat aws-credentials.py", "aws-credentials.py"], ["cat token-dump.ts", "token-dump.ts"], ["cat test-token.ts", "test-token.ts"], ["cat cert.p12", "cert.p12"], ["cat /etc/a.ts", "/etc/a.ts"], ["cat ../token.test.ts", "../token.test.ts"], ["cd .. && cat token.test.ts", "token.test.ts"], ["npx vitest --config=/etc/x.ts", "/etc/x.ts"], ["cat config.yml | grep password", "password"], ["cat .env | grep pass", ".env"], ["grep -e x -e token a.yml", "token"]]) {
      expect(text(line), line).toContain(kept);
    }
    for (const line of ["grep password src/a.ts", "cat src/a.ts | grep password", "grep -rn --include='*.ts' password src", "rg -g '*.ts' password"]) expect(text(line), line).not.toContain("password");
  });
});

describe("a text it writes", () => {
  const write = (path: string, body = "x") => `cat > ${path} <<'EOF'\n${body}\nEOF\n`;

  it("is given apart, for a plain source file or document", () => {
    expect(simpleLine(`${write("src/a.test.ts", "a\n$(b)")}npm test`)).toMatchObject({ text: "cat > src/a.test.ts\nnpm test", place: "cat > src/a.test.ts\nnpm test", written: [{ paths: ["src/a.test.ts"], text: "a\n$(b)" }], runs: true });
    expect(simpleLine(`mkdir a; ${write("'a b.md'")}`)).toMatchObject({ runs: true });
    expect(simpleLine(write("a.md"))).toMatchObject({ runs: false, written: [{ paths: ["a.md"], text: "x" }] });
    expect(simpleLine("cat >> a.ts <<\"E\"\nE")).toMatchObject({ written: [{ paths: ["a.ts"], text: "" }] });
  });

  it("is not one to a file a tool or git reads by itself, or in another form", () => {
    for (const path of [".husky/pre-commit", ".git/hooks/x", ".github/workflows/a.md", "package.json", "vitest.config.ts", "eslint.config.js", "conftest.py", "a.sh", "Makefile", ".env", "hooks/a.js", "src/setup.ts", "tsconfig.json", "p.awk", "a", "$D/a.ts", "~/a.ts", "node_modules/a.js"]) expect(simpleLine(write(path)), path).toBeNull();
    for (const line of ["cat > a.md <<E\nx\nE", "cat > a.md <<'E'\nx", "cat > a.md <<'E' | sh\nx\nE", "cat >| a.md <<'E'\nx\nE", "cat b > a.md <<'E'\nx\nE", "cat > a.md > b.md <<'E'\nx\nE", "cat <<'E' > a.md\nx\nE", "tee a.md <<'E'\nx\nE", "awk -f - \\\ncat > a.md <<'E'\nx\nE", "cat > a.md <<-'E'\nx\nE", "ls | cat > a.md <<'E'\nx\nE"]) {
      expect(simpleLine(line), line).toBeNull();
    }
  });
});

// The reader's claim is about shells, so shells are asked: for every line it
// takes, each program receives the very words it says, in every shell here.
describe("what real shells make of a line it takes", () => {
  const shells = ["/bin/bash", "/bin/sh", "/bin/zsh", "/bin/dash", "/bin/ksh"].filter((shell) => existsSync(shell));
  const pieces = ["P", "P", " P ", " ", " ", "a", "-x", "/", "=", ":", "%", "+", "'", "'", "\"", "\"", "\\", "\\n", "\\|", "$", "\"$\"", "`", "!", "ℹ", "é", "\u00a0", "\u3000", "\n", "\n", ";", " && ", " | ", "|", "&", " 2>&1", ">", "<", "#", "*", "~", "{", "(", ")", "\t", "\\\n", "\\\\", "$'", "'a b'", "\"c d\"", "\"\\.x$\"", "''", "\"\"", "a~1", "~", " 2>/dev/null", " >/dev/null", "TZ=UTC P", "\nTZ=a P ", " <<'E'\nb $x\nE\n", " \"$(cat <<'E'\nq `x` $(y) 'z\nE\n)\"", "\"$(cat <<'E'\nl) (\nE\n)\""];
  const sequence = (seed: number) => () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  it.skipIf(!shells.length)("is what it says, word for word", () => {
    const base = temp("omb-simple-line-");
    const bin = join(base, "bin");
    const cwd = join(base, "cwd");
    for (const folder of [bin, cwd]) mkdirSync(folder);
    // Appends what it was given, each word ended by \x01, to a file: a pipe
    // takes the output. In one write, as a pipe's programs run at once.
    writeFileSync(join(bin, "P"), "#!/bin/sh\nend=$(printf '\\001')\nall=\nfor a in \"$@\"; do all=\"$all$a$end\"; done\nprintf '%s\\002' \"$all\" >> \"$OUT\"\n");
    chmodSync(join(bin, "P"), 0o755);
    const calls = (path: string) => readFileSync(path, "utf8").split("\u0002").slice(0, -1).map((call) => call.split("\u0001").slice(0, -1));
    const next = sequence(Number(process.env.SIMPLE_LINE_SEED ?? 1));
    const wanted = Number(process.env.SIMPLE_LINE_CASES ?? 40);
    let taken = 0;
    for (let tries = 0; taken < wanted && tries < wanted * 4_000; tries++) {
      const line = `P ${Array.from({ length: 1 + Math.floor(next() * 9) }, () => pieces[Math.floor(next() * pieces.length)]).join("")}`;
      const read = simpleWords(line);
      if (!read || read.some(([program]) => program !== "P")) continue;
      taken += 1;
      const said = read.map((words) => words.slice(1)).sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1));
      for (const [index, shell] of shells.entries()) {
        const out = join(base, `${taken}-${index}`);
        writeFileSync(out, "");
        const old = line.includes("$(cat") && /ba?sh$|\/sh$/.test(shell);
        try {
          execFileSync(shell, [...(shell.endsWith("zsh") ? ["-f"] : []), "-c", line], { cwd, env: { PATH: `${bin}:/bin:/usr/bin`, OUT: out }, stdio: ["ignore", "ignore", "ignore"], timeout: 10_000 });
        } catch (error) {
          if (!old) throw error;
        }
        // bash 3.2 may refuse a construct whose text leaves a quote open, not
        // always with an error: what it runs is then still only what is said.
        if (old) {
          execFileSync("/bin/sleep", ["0.05"]);
          for (const call of calls(out)) expect(said, line).toContainEqual(call);
          continue;
        }
        // A shell may be done before the first programs of a pipe are.
        const ended = () => readFileSync(out, "utf8").split("\u0002").length - 1;
        for (let waits = 0; ended() < said.length && waits < 200; waits++) execFileSync("/bin/sleep", ["0.02"]);
        const got = calls(out).sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1));
        expect({ shell, line, got }).toEqual({ shell, line, got: said });
      }
    }
    expect(taken).toBe(wanted);
  }, 600_000);
});
