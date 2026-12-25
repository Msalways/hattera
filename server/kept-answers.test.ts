// The one store of lasting answers: who may use one, when it goes, and what
// the decision log hears.
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, parse, sep, win32 } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { ApprovalMode } from "../shared/approval-mode.ts";
import { THIS_ACTION, type LastingAllow } from "../shared/lasting-allow.ts";
import type { NewDecisionRow } from "./decision-log.ts";
import type { ResolveFs } from "./lead-review/data-folder.ts";
import { AgentHeldFile, editsVisibleFileIn, KeptAnswers, scopeCovers, type AskedAction } from "./kept-answers.ts";

const bash = (command: string) => ({ tool: "Bash", input: { command } });
const asked = (tool: string, extra: Partial<AskedAction> = {}): AskedAction => ({ tool, input: {}, keys: [], summary: `use ${tool}`, ...extra });
const everyUse = (tool: string): LastingAllow => ({ id: "t", scope: { kind: "tool", tool }, lasts: "conversation" });
const agentsOwn: LastingAllow = { id: "a", scope: { kind: "agent", label: "Allow everything" }, lasts: "agent" };
const turn = { threadId: "t1", botId: "scout" };

function fixture(level: ApprovalMode | "gone" | null = "auto") {
  const rows: NewDecisionRow[] = [];
  const state = { level };
  const kept = new KeptAnswers();
  kept.bind({ levelOf: () => state.level, protects: () => false, log: (row) => rows.push(row) });
  return { kept, engine: kept.forEngine("claude"), rows, state };
}

afterEach(() => { vi.useRealTimers(); });

describe("who a kept answer answers for", () => {
  it("covers the bot it was given to, in that conversation, on that engine", () => {
    const { kept, engine } = fixture();
    engine.keep(turn, asked("WebFetch"), everyUse("WebFetch"), "r1");
    expect(engine.covering(turn, asked("WebFetch"))).toMatchObject({ botId: "scout", threadId: "t1", given: { requestId: "r1", tool: "WebFetch" } });
    expect(engine.covering(turn, asked("WebSearch"))).toBeNull();
    expect(engine.covering({ ...turn, botId: "pepper" }, asked("WebFetch"))).toBeNull();
    expect(engine.covering({ ...turn, threadId: "t2" }, asked("WebFetch"))).toBeNull();
    expect(kept.forEngine("codex").covering(turn, asked("WebFetch"))).toBeNull();
  });

  it("never answers a guest's turn, offers it nothing and keeps nothing from it", () => {
    const { kept, engine } = fixture();
    const guest = { ...turn, guestConfined: true };
    engine.keep(turn, asked("WebFetch"), everyUse("WebFetch"), "r1");
    expect(engine.covering(guest, asked("WebFetch"))).toBeNull();
    expect(engine.offers(guest, asked("WebFetch"), [THIS_ACTION])).toEqual([]);
    engine.keep(guest, asked("Read"), everyUse("Read"), "r2");
    expect(kept.list()).toHaveLength(1);
  });

  it("never answers a send, by either of the tool's names, and offers no lasting choice for one", () => {
    const { kept, engine } = fixture();
    for (const send of [asked("mcp__mail__send_email", { keys: ["k"] }), asked("other", { names: ["mail", "send_email"], keys: ["k"] }),
      asked("mcp__composio__COMPOSIO_MULTI_EXECUTE_TOOL", { input: { tools: [{ tool_slug: "GMAIL_SEND_EMAIL" }] }, keys: ["k"] })]) {
      expect(engine.offers(turn, send, [THIS_ACTION])).toEqual([]);
      engine.keep(turn, send, THIS_ACTION, "r1", "k");
      expect(engine.covering(turn, send)).toBeNull();
    }
    expect(kept.list()).toEqual([]);
    expect(engine.offers(turn, asked("shell", { names: ["shell"] }), [THIS_ACTION])).toEqual([THIS_ACTION]);
    // what cannot be named cannot be allowed for good
    expect(engine.offers(turn, asked("other", { names: null }), [THIS_ACTION])).toEqual([]);
  });
});

describe("when a kept answer goes", () => {
  it.each([["auto", "ask"], ["full", "auto"], ["edits", "ask"], ["custom", "auto"]] as const)("goes when the level is lowered (%s to %s)", (from, to) => {
    const { kept, engine, state } = fixture(from);
    engine.keep(turn, asked("WebFetch"), everyUse("WebFetch"), "r1");
    state.level = to;
    kept.levelsChanged();
    expect(engine.covering(turn, asked("WebFetch"))).toBeNull();
    expect(kept.list()).toEqual([]);
  });

  it("stays when the level is raised, and goes when that is lowered again", () => {
    const { kept, engine, state } = fixture("ask");
    engine.keep(turn, asked("WebFetch"), everyUse("WebFetch"), "r1");
    state.level = "auto";
    kept.levelsChanged();
    expect(kept.list()).toHaveLength(1);
    state.level = "ask";
    kept.levelsChanged();
    expect(kept.list()).toEqual([]);
  });

  it("stays while a raise waits for its confirmation, when the level cannot be told", () => {
    const { kept, engine, state } = fixture("auto");
    engine.keep(turn, asked("WebFetch"), everyUse("WebFetch"), "r1");
    for (const level of [null, "full"] as const) { state.level = level; kept.levelsChanged(); }
    expect(kept.list()).toHaveLength(1);
    // a raise taken back below where it started is a lowering
    state.level = "ask"; kept.levelsChanged();
    expect(kept.list()).toEqual([]);
  });

  it("goes with its conversation, a rewind, its turn, its bot, or when removed", () => {
    const { kept, engine, state } = fixture();
    const give = (lasts: "conversation" | "turn" = "conversation") => engine.keep(turn, asked("WebFetch"), { ...everyUse("WebFetch"), lasts }, "r1");
    give(); state.level = "gone"; kept.levelsChanged();
    expect(kept.list()).toEqual([]);
    state.level = "auto";
    give(); engine.endTurn(turn);
    expect(kept.list()).toHaveLength(1);
    kept.startOver("scout", "t1");
    expect(kept.list()).toEqual([]);
    give("turn"); engine.endTurn(turn);
    expect(kept.list()).toEqual([]);
    give(); kept.forgetBot("scout");
    expect(kept.list()).toEqual([]);
    give();
    expect(kept.remove(kept.list()[0]!.id)).toBe(true);
    expect(engine.covering(turn, asked("WebFetch"))).toBeNull();
  });

  it("keeps listing one the agent holds, which Hattera stops repeating but cannot remove", () => {
    const { kept, engine, state } = fixture("auto");
    engine.keep(turn, asked("shell"), agentsOwn, "r1", "op");
    expect(engine.covering(turn, asked("shell", { keys: ["op"] }))).not.toBeNull();
    expect(kept.remove(kept.list()[0]!.id)).toBe(false);
    state.level = "ask"; kept.levelsChanged();
    expect(engine.covering(turn, asked("shell", { keys: ["op"] }))).toBeNull();
    expect(kept.list()).toMatchObject([{ heldBy: "agent", active: false }]);
    // picked again it is one entry, not two
    engine.keep(turn, asked("shell"), agentsOwn, "r2", "op");
    expect(kept.list()).toMatchObject([{ active: true, given: { requestId: "r2" } }]);
    kept.forgetBot("scout");
    expect(kept.list()).toEqual([]);
  });
});

describe("what an agent holds outlives a restart", () => {
  it("is saved and listed again, not repeated, and a damaged file is neither read nor replaced", () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-kept-"));
    try {
      const file = join(dir, "kept-by-agents.json");
      const before = new KeptAnswers(new AgentHeldFile(file));
      before.forEngine("grok").keep(turn, asked("shell"), agentsOwn, "r1", "op");
      before.forEngine("grok").keep(turn, asked("Read"), everyUse("Read"), "r2");
      const after = new KeptAnswers(new AgentHeldFile(file));
      expect(after.list()).toMatchObject([{ heldBy: "agent", active: false, covers: { label: "Allow everything" } }]);
      expect(after.forEngine("grok").covering(turn, asked("shell", { keys: ["op"] }))).toBeNull();
      after.forgetBot("scout");
      expect(new KeptAnswers(new AgentHeldFile(file)).list()).toEqual([]);

      writeFileSync(file, '{"version":1,"answers":[{"id":3}]}');
      const damaged = new KeptAnswers(new AgentHeldFile(file));
      expect(damaged.readable).toBe(false);
      damaged.forEngine("grok").keep(turn, asked("shell"), agentsOwn, "r3", "op");
      expect(readFileSync(file, "utf8")).toContain('{"id":3}');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("what the decision log hears", () => {
  it("writes the first use at once and counts a loop into one row a minute", () => {
    vi.useFakeTimers();
    const { kept, engine, rows } = fixture();
    engine.keep(turn, asked("WebFetch"), everyUse("WebFetch"), "r1");
    const answer = engine.covering(turn, asked("WebFetch"))!;
    engine.used(answer, asked("WebFetch"));
    expect(rows).toEqual([{ threadId: "t1", botId: "scout", tool: "WebFetch", summary: "use WebFetch", decision: "auto-approved",
      source: "kept-answer", rule: answer.id, reach: { covers: { kind: "tool", tool: "WebFetch" }, lasts: "conversation" }, uses: 1 }]);
    for (let use = 0; use < 500; use += 1) engine.used(answer, asked("WebFetch"));
    expect(rows).toHaveLength(1);
    vi.advanceTimersByTime(60_000);
    expect(rows).toHaveLength(2);
    expect(rows[1]).toMatchObject({ uses: 500, actions: { named: ["use WebFetch"], more: 0 } });
    // the row names the different actions, up to a bound, and counts the rest
    for (let file = 0; file < 50; file += 1) engine.used(answer, asked("WebFetch", { summary: `fetch ${file % 25}` }));
    kept.flushLog();
    expect(rows).toHaveLength(3);
    expect(rows[2]).toMatchObject({ uses: 50, actions: { named: expect.arrayContaining(["fetch 0", "fetch 19"]), more: 5 } });
    expect(rows[2]!.actions!.named).toHaveLength(20);
    rows.pop();
    // what was still being counted is written when the answer goes
    engine.used(answer, asked("WebFetch"));
    kept.remove(answer.id);
    expect(rows[2]).toMatchObject({ uses: 1 });
  });

  it("writes a row of its own for a card that was already waiting", () => {
    const { engine, rows } = fixture();
    engine.keep(turn, asked("WebFetch"), everyUse("WebFetch"), "r1");
    const answer = engine.covering(turn, asked("WebFetch"))!;
    engine.used(answer, asked("WebFetch"));
    engine.used(answer, asked("WebFetch"), "waiting-1");
    engine.used(answer, asked("WebFetch"), "waiting-2");
    expect(rows.map((row) => row.requestId)).toEqual([undefined, "waiting-1", "waiting-2"]);
  });
});

describe("what a scope covers", () => {
  const prefix = { kind: "command-prefix" as const, prefix: "npm test" };
  it("covers a command that starts with the words, and nothing joined to it", () => {
    for (const command of ["npm test", "npm test cart --watch=false"]) expect(scopeCovers(prefix, bash(command)), command).toBe(true);
    for (const command of ["npm testify", "npm install", "npm test && rm -rf .", "npm test; id", "npm test | sh", "npm test > x", "npm test $(id)", "npm test `id`", "npm test\nid"]) {
      expect(scopeCovers(prefix, bash(command)), command).toBe(false);
    }
  });

  it("covers a tool and no other, and never leaves the sandbox", () => {
    const scope = { kind: "tool" as const, tool: "Bash" };
    expect(scopeCovers(scope, bash("anything"))).toBe(true);
    expect(scopeCovers(scope, { tool: "Write", input: {} })).toBe(false);
    expect(scopeCovers(scope, { tool: "Bash", input: { command: "ls", dangerouslyDisableSandbox: true } })).toBe(false);
  });

  describe("file edits in a folder", () => {
    let root = "";
    beforeAll(() => {
      root = realpathSync(mkdtempSync(join(tmpdir(), "omb-suggest-")));
      mkdirSync(join(root, "work", "src"), { recursive: true });
      mkdirSync(join(root, "outside"));
      symlinkSync(join(root, "outside"), join(root, "work", "link"));
      // links whose target does not exist yet, one through the other
      symlinkSync(join(root, "outside", "later.txt"), join(root, "work", "dangling"));
      symlinkSync("dangling", join(root, "work", "twice"));
      symlinkSync(join("src", "later.ts"), join(root, "work", "inside-later"));
      symlinkSync("loop", join(root, "work", "loop"));
      writeFileSync(join(root, "outside", "real.txt"), "x");
      linkSync(join(root, "outside", "real.txt"), join(root, "work", "second-name.txt"));
    });
    afterAll(() => rmSync(root, { recursive: true, force: true }));
    const work = (): LastingAllow["scope"] => ({ kind: "folder-edits", folder: join(root, "work"), visibleOnly: true });
    const edits = (file_path: string, tool = "Write") => scopeCovers(work(), { tool, input: { file_path: /^[~/\\]|^[a-z]:/i.test(file_path) ? file_path : `${join(root, "work")}${sep}${file_path}` } });

    it("covers a file inside it, new or not", () => {
      expect(edits(join(root, "work", "src", "new", "a.ts"))).toBe(true);
      expect(edits("src/a.ts", "Edit")).toBe(true);
    });
    it("does not guess which folder a relative path is in", () => {
      for (const file_path of ["src/a.ts", "./src/a.ts", "a.ts"]) {
        expect(scopeCovers(work(), { tool: "Write", input: { file_path, cwd: join(root, "work") } }), file_path).toBe(false);
      }
    });
    it("is for the folder the person saw, not for another one put in its place", () => {
      const at = join(root, "mine"), other = join(root, "outside");
      const choice = (): LastingAllow => ({ id: "f", scope: { kind: "folder-edits", folder: at, visibleOnly: true }, lasts: "conversation" });
      const edit = asked("Write", { input: { file_path: join(at, "a.ts") } });
      const swap = () => { rmSync(at, { recursive: true, force: true }); symlinkSync(other, at); };
      const fresh = () => { rmSync(at, { recursive: true, force: true }); mkdirSync(at); };
      for (const match of [undefined, "folder:mine"]) {
        const request = { ...edit, keys: ["folder:mine"] };
        fresh();
        const { kept, engine } = fixture();
        engine.keep(turn, request, choice(), "r1", match);
        expect(engine.covering(turn, request)).not.toBeNull();
        swap();
        expect(engine.covering(turn, request)).toBeNull();
        // still listed, and a new yes takes its place
        expect(kept.list()).toHaveLength(1);
        engine.keep(turn, request, choice(), "r2", match);
        expect(engine.covering(turn, request)?.given.requestId).toBe("r2");
        expect(kept.list()).toHaveLength(1);
        // replaced while the card was waiting: the yes was for the first one
        fresh();
        const [offered] = engine.offers(turn, request, [choice()]);
        swap();
        engine.keep(turn, request, offered!, "r3", match);
        expect(engine.covering(turn, request)).toBeNull();
      }
    });
    it("covers nothing when the folder could not be told, and is listed and removed all the same", () => {
      const { kept, engine } = fixture();
      const folder = join(root, "later"), request = asked("edit", { keys: ["folder:later"] });
      engine.keep(turn, request, { id: "f", scope: { kind: "folder-edits", folder }, lasts: "conversation" }, "r1", "folder:later");
      expect(engine.covering(turn, request)).toBeNull();
      mkdirSync(folder);
      expect(engine.covering(turn, request)).toBeNull();
      const [listed] = kept.list();
      expect(listed).toMatchObject({ covers: { kind: "folder-edits", folder }, heldBy: "hattera", active: true });
      expect(kept.remove(listed!.id)).toBe(true);
      expect(kept.list()).toEqual([]);
    });
    it("covers nothing when the folder is a whole disk", () => {
      expect(scopeCovers({ kind: "folder-edits", folder: parse(root).root, visibleOnly: true }, { tool: "Write", input: { file_path: join(root, "work", "a.ts") } })).toBe(false);
    });
    it("follows links that point nowhere yet, and links to links", () => {
      expect(edits("inside-later")).toBe(true);
      for (const path of ["dangling", "twice", "link/new.txt", "link/../outside/a", "loop", "second-name.txt"]) expect(edits(path), path).toBe(false);
    });
    it("does not cover a path it cannot place for certain", () => {
      for (const path of ["~/a.ts", "~other/a.ts", "src/a\0.ts", "src/a\n.ts", "src/missing/../a.ts"]) expect(edits(path), JSON.stringify(path)).toBe(false);
    });
    it("never reaches Hattera's own folders, wherever they are", () => {
      const kept = new KeptAnswers();
      const data = join(root, "work", "data");
      kept.bind({ levelOf: () => "ask", log: () => undefined, protects: (_bot, _thread, path, holds) => path.startsWith(data) || (holds && data.startsWith(path)) });
      const engine = kept.forEngine("claude");
      const folder: LastingAllow = { id: "f", scope: { kind: "folder-edits", folder: join(root, "work"), visibleOnly: true }, lasts: "conversation" };
      const edit = (file_path: string) => asked("Write", { input: { file_path: join(root, "work", file_path) } });
      engine.keep(turn, edit("src/a.ts"), folder, "r1");
      expect(engine.covering(turn, edit("src/b.ts"))).not.toBeNull();
      expect(engine.covering(turn, edit("data/config.json"))).toBeNull();
      expect(engine.offers(turn, edit("data/config.json"), [THIS_ACTION, folder])).toEqual([THIS_ACTION]);
      // an engine that asks for the folder itself, with the data folder inside
      expect(engine.offers(turn, asked("edit"), [folder])).toEqual([]);
    });
    it("covers it under every spelling of the folder, on a disk that ignores case", ({ skip }) => {
      const shouted = join(root, "WORK");
      if (!existsSync(shouted)) skip("this disk tells upper and lower case apart");
      expect(edits(join(shouted, "src", "a.ts"))).toBe(true);
      expect(edits(join(shouted, "src", ".env"))).toBe(false);
    });
    it("covers nothing outside it, behind a link out of it, hidden, or not an edit", () => {
      for (const path of [join(root, "outside", "a"), "../outside/a", "link/a", ".git/hooks/pre-commit", "src/.env"]) expect(edits(path), path).toBe(false);
      expect(edits("src/a.ts", "Read")).toBe(false);
    });
  });

  // A stand-in Windows disk, so that every system checks it: folders have a
  // short name beside their own, and only what is listed is there.
  describe("file edits in a folder on Windows", () => {
    const LONG: Record<string, string> = { "runner~1": "runneradmin", "git~1": ".git", "notes~1": "notes of today" };
    const THERE = ["C:\\", "C:\\work", "C:\\work\\src", "C:\\work\\.git", "C:\\work\\notes of today", "C:\\other", "C:\\Users", "C:\\Users\\runneradmin",
      "C:\\Users\\runneradmin\\work", "D:\\", "D:\\work", "\\\\srv\\share\\", "\\\\srv\\share\\work"];
    const native = (path: string) => {
      // Hattera's own current drive here is C:
      const plain = path.replace(/^\\\\\?\\(?=[a-z]:)/i, "").replace(/^[\\/](?![\\/])/, "C:\\");
      const { root } = win32.parse(plain);
      const long = root.replaceAll("/", "\\") + plain.slice(root.length).split(/[\\/]/).map((name) => LONG[name.toLowerCase()] ?? name).join("\\");
      const found = THERE.find((entry) => entry.toLowerCase() === long.toLowerCase());
      if (!found) throw Object.assign(new Error("none"), { code: "ENOENT" });
      return found;
    };
    const diskWith = (inoOf: (index: number) => bigint, spelled = native) => {
      const fs: ResolveFs = {
        lstat: (path) => ({ isSymbolicLink: () => false, isDirectory: () => true, dev: 1n, nlink: 1n, ino: inoOf(THERE.indexOf(native(path))) }),
        readlink: () => { throw new Error("no links here"); },
      };
      return { fs, system: { platform: "win32" as const, real: native, native: spelled } };
    };
    const disk = diskWith((index) => BigInt(index + 1));
    const edits = (folder: string, file_path: string, on = disk) => editsVisibleFileIn(folder, { file_path }, on);

    it("covers a file inside it under the long name, the short name or another case", () => {
      const long = "C:\\Users\\runneradmin\\work", short = "C:\\Users\\RUNNER~1\\work";
      for (const [folder, other] of [[long, short], [short, long], [long, long.toUpperCase()], [long, "c:/Users/runneradmin/work"]] as const) {
        expect(edits(folder, `${other}\\src\\a.ts`), `${folder} ${other}`).toBe(true);
        expect(edits(folder, `${other}2\\a.ts`), `${folder} ${other}`).toBe(false);
      }
      expect(edits("C:\\work", "C:\\work\\NOTES~1\\a.ts")).toBe(true);
    });
    it("covers no new file in a hidden folder, whichever name the folder is given", () => {
      for (const path of [".git\\config", "GIT~1\\config", "git~1\\hooks\\pre-commit", "src\\.env"]) expect(edits("C:\\work", `C:\\work\\${path}`), path).toBe(false);
    });
    it("covers nothing where a name is not the one that would be opened", () => {
      for (const path of ["git~1.\\config", "git~1 \\config", "git~1::$INDEX_ALLOCATION\\config", "a.ts:part"]) expect(edits("C:\\work", `C:\\work\\${path}`), path).toBe(false);
    });
    it("covers no device, which Windows opens from any folder", () => {
      for (const name of ["con", "NUL", "aux.ts", "com1", "LPT9.txt", "nul .txt", "src\\prn.tar.gz", "CONOUT$", "com\u00b2"]) expect(edits("C:\\work", `C:\\work\\${name}`), name).toBe(false);
      for (const name of ["console.ts", "com10", "nullable.ts", "aux-1.ts", "my.con"]) expect(edits("C:\\work", `C:\\work\\${name}`), name).toBe(true);
    });
    it("covers nothing when the names on disk cannot be read", () => {
      const unread = diskWith((index) => BigInt(index + 1), (path) => { if (/git/i.test(path)) throw new Error("EPERM"); return native(path); });
      expect(edits("C:\\work", "C:\\work\\GIT~1\\config", unread)).toBe(false);
      expect(edits("C:\\work", "C:\\work\\src\\a.ts", unread)).toBe(true);
    });
    it("takes no other folder for it because of an id: a shared one, or none", () => {
      const shared = diskWith((index) => (index === 0 ? 1n : 7n));
      expect(edits("C:\\work", "C:\\other\\a.ts", shared)).toBe(false);
      expect(edits("C:\\work", "C:\\work\\src\\a.ts", shared)).toBe(true);
      // two ids that are one number once rounded
      const close = diskWith((index) => 2n ** 60n + BigInt(index));
      expect(edits("C:\\work", "C:\\other\\a.ts", close)).toBe(false);
      expect(edits("C:\\work", "C:\\work\\a.ts", close)).toBe(true);
      for (const file of ["C:\\other\\a.ts", "C:\\work\\a.ts"]) expect(edits("C:\\work", file, diskWith(() => 0n)), file).toBe(false);
    });
    it("takes no path for the folder by its name alone", () => {
      let asked = 0;
      const swapped = { ...disk, fs: { ...disk.fs, lstat: (path: string) => ({ ...disk.fs.lstat(path), ino: BigInt(++asked) }) } };
      expect(edits("C:\\work", "C:\\work\\a.ts", swapped)).toBe(false);
    });
    it("places no path that leaves its drive or its folder open", () => {
      for (const path of ["\\work\\a.ts", "/work/a.ts", "/c/work/a.ts", "C:a.ts", "D:a.ts", "a.ts", "src\\a.ts"]) expect(edits("C:\\work", path), path).toBe(false);
      expect(edits("\\work", "C:\\work\\a.ts")).toBe(false);
    });
    it("covers a share or a \\\\?\\ path only where it is the folder", () => {
      for (const path of ["\\\\srv\\share\\work\\a.ts", "\\\\?\\C:\\other\\a.ts", "\\\\?\\D:\\work\\a.ts", "D:\\work\\a.ts"]) expect(edits("C:\\work", path), path).toBe(false);
      expect(edits("C:\\work", "\\\\?\\C:\\work\\a.ts")).toBe(true);
      expect(edits("\\\\srv\\share\\work", "\\\\srv\\share\\work\\a.ts")).toBe(true);
    });
  });
});
