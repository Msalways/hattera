// The one store of lasting answers: who may use one, when it goes, and what
// the decision log hears.
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, parse, sep, win32 } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { ApprovalMode } from "../shared/approval-mode.ts";
import { THIS_ACTION, type LastingAllow } from "../shared/lasting-allow.ts";
import { connectionIdentity, EDITION_HEADER } from "./connections/types.ts";
import type { McpServerSpec } from "./contracts.ts";
import type { NewDecisionRow } from "./decision-log.ts";
import { dataFolderGuard, placeCommand, type ResolveFs } from "./lead-review/data-folder.ts";
import { AgentHeldFile, editsVisibleFileIn, KeptAnswers, scopeCovers, type AskedAction, type AskingTurn, type EngineKeptAnswers } from "./kept-answers.ts";
import { pathOnDisk } from "./workspaces/real-path.ts";

const bash = (command: string) => ({ tool: "Bash", input: { command } });
const asked = (tool: string, extra: Partial<AskedAction> = {}): AskedAction => ({ tool, input: {}, keys: [], summary: `use ${tool}`, ...extra });
const everyUse = (tool: string): LastingAllow => ({ id: "t", scope: { kind: "tool", tool }, lasts: "conversation" });
const agentsOwn: LastingAllow = { id: "a", scope: { kind: "agent", label: "Allow everything" }, lasts: "agent" };
const turn = { threadId: "t1", botId: "scout" };

/** What a driver does: the choice is on a card, and the person picks it. */
function pick(engine: EngineKeptAnswers, by: AskingTurn, request: AskedAction, choice: LastingAllow, requestId: string, match?: string) {
  const [offered] = engine.offers(by, request, [choice]);
  engine.keep(by, request, offered ?? choice, requestId, match);
}

function fixture(level: ApprovalMode | "gone" | null = "auto", guard = dataFolderGuard({ dataFolders: [] })) {
  const rows: NewDecisionRow[] = [];
  const state: { level: typeof level; now: Record<string, McpServerSpec> } = { level, now: {} };
  const kept = new KeptAnswers();
  kept.bind({ levelOf: () => state.level, folders: () => guard, log: (row) => rows.push(row),
    connectionNow: (name) => (state.now[name] ? connectionIdentity(state.now[name]) : undefined) });
  return { kept, engine: kept.forEngine("claude"), rows, state };
}

afterEach(() => { vi.useRealTimers(); });

describe("who a kept answer answers for", () => {
  it("covers the bot it was given to, in that conversation, on that engine", () => {
    const { kept, engine } = fixture();
    pick(engine, turn, asked("WebFetch"), everyUse("WebFetch"), "r1");
    expect(engine.covering(turn, asked("WebFetch"))).toMatchObject({ botId: "scout", threadId: "t1", given: { requestId: "r1", tool: "WebFetch" } });
    expect(engine.covering(turn, asked("WebSearch"))).toBeNull();
    expect(engine.covering({ ...turn, botId: "pepper" }, asked("WebFetch"))).toBeNull();
    expect(engine.covering({ ...turn, threadId: "t2" }, asked("WebFetch"))).toBeNull();
    expect(kept.forEngine("codex").covering(turn, asked("WebFetch"))).toBeNull();
  });

  it("never answers a guest's turn, offers it nothing and keeps nothing from it", () => {
    const { kept, engine } = fixture();
    const guest = { ...turn, guestConfined: true };
    pick(engine, turn, asked("WebFetch"), everyUse("WebFetch"), "r1");
    expect(engine.covering(guest, asked("WebFetch"))).toBeNull();
    expect(engine.offers(guest, asked("WebFetch"), [THIS_ACTION])).toEqual([]);
    pick(engine, guest, asked("Read"), everyUse("Read"), "r2");
    expect(kept.list()).toHaveLength(1);
  });

  it("never answers a send, by either of the tool's names, and offers no lasting choice for one", () => {
    const { kept, engine } = fixture();
    for (const send of [asked("mcp__mail__send_email", { keys: ["k"] }), asked("other", { names: ["mail", "send_email"], keys: ["k"] }),
      asked("mcp__composio__COMPOSIO_MULTI_EXECUTE_TOOL", { input: { tools: [{ tool_slug: "GMAIL_SEND_EMAIL" }] }, keys: ["k"] })]) {
      expect(engine.offers(turn, send, [THIS_ACTION])).toEqual([]);
      pick(engine, turn, send, THIS_ACTION, "r1", "k");
      expect(engine.covering(turn, send)).toBeNull();
    }
    expect(kept.list()).toEqual([]);
    expect(engine.offers(turn, asked("shell", { names: ["shell"], input: { command: "ls" }, folder: tmpdir() }), [THIS_ACTION])).toEqual([{ ...THIS_ACTION, forCommand: true }]);
    // what cannot be named cannot be allowed for good
    expect(engine.offers(turn, asked("other", { names: null }), [THIS_ACTION])).toEqual([]);
  });
});

describe("when a kept answer goes", () => {
  it.each([["auto", "ask"], ["full", "auto"], ["edits", "ask"], ["custom", "auto"]] as const)("goes when the level is lowered (%s to %s)", (from, to) => {
    const { kept, engine, state } = fixture(from);
    pick(engine, turn, asked("WebFetch"), everyUse("WebFetch"), "r1");
    state.level = to;
    kept.levelsChanged();
    expect(engine.covering(turn, asked("WebFetch"))).toBeNull();
    expect(kept.list()).toEqual([]);
  });

  it("stays when the level is raised, and goes when that is lowered again", () => {
    const { kept, engine, state } = fixture("ask");
    pick(engine, turn, asked("WebFetch"), everyUse("WebFetch"), "r1");
    state.level = "auto";
    kept.levelsChanged();
    expect(kept.list()).toHaveLength(1);
    state.level = "ask";
    kept.levelsChanged();
    expect(kept.list()).toEqual([]);
  });

  it("stays while a raise waits for its confirmation, when the level cannot be told", () => {
    const { kept, engine, state } = fixture("auto");
    pick(engine, turn, asked("WebFetch"), everyUse("WebFetch"), "r1");
    for (const level of [null, "full"] as const) { state.level = level; kept.levelsChanged(); }
    expect(kept.list()).toHaveLength(1);
    // a raise taken back below where it started is a lowering
    state.level = "ask"; kept.levelsChanged();
    expect(kept.list()).toEqual([]);
  });

  it("goes with its conversation, a rewind, its turn, its bot, or when removed", () => {
    const { kept, engine, state } = fixture();
    const give = (lasts: "conversation" | "turn" = "conversation") => pick(engine, turn, asked("WebFetch"), { ...everyUse("WebFetch"), lasts }, "r1");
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

  describe("with a connection it was for", () => {
    type Given = NonNullable<AskingTurn["integrations"]>["custom"];
    const mail = (edition: string): NonNullable<Given> => ({
      // another bearer each time, as after a Stop
      mail: { type: "http", url: "http://127.0.0.1:1/api/internal/connections/mail", headers: { Authorization: `Bearer ${Math.random()}`, [EDITION_HEADER]: edition } },
    });
    const notes = (version = "1"): NonNullable<Given> => ({ notes: { command: "node", args: [version], env: {} } });
    const given = (custom: Given) => ({ ...turn, integrations: { custom } });
    /** As the server does: these are the bot's connections now, and `name` changed. */
    function change(at: ReturnType<typeof fixture>, name: string, now: NonNullable<Given>) {
      at.state.now = now;
      at.kept.connectionChanged(name);
    }
    const label = asked("other", { names: ["read"], keys: ["k"] });
    const tools = (kept: KeptAnswers) => kept.list().filter((answer) => answer.active).map((answer) => answer.given.tool).sort();
    // As a driver or a tool names one.
    const ways: [string, AskedAction, AskedAction][] = [
      ["full name", asked("mcp__mail__read", { keys: ["m"] }), asked("mcp__notes__read", { keys: ["n"] })],
      ["its server", asked("mail_read", { server: "mail", names: ["read"], keys: ["m"] }), asked("notes_read", { server: "notes", names: ["read"], keys: ["n"] })],
      ["its input", asked("ReadFromServer", { input: { server: "mail", uri: "a" }, keys: ["m"] }), asked("ReadFromServer", { input: { server: "notes", uri: "a" }, keys: ["n"] })],
    ];

    it.each(ways)("goes when that one is another, and no other's does (%s)", (_way, ofMail, ofNotes) => {
      const at = fixture();
      const { kept, engine } = at;
      const fetching = asked("WebFetch", { keys: ["k"] });
      const all = { ...mail("a"), ...notes() };
      at.state.now = all;
      for (const request of [ofMail, ofNotes, fetching]) pick(engine, given(all), request, THIS_ACTION, request.tool, request.keys[0]);
      expect(engine.covering(given({ ...mail("a"), ...notes() }), ofMail)).not.toBeNull();
      // Nobody has told of a change yet: it answers for what it was given for.
      expect(engine.covering(given({ ...mail("b"), ...notes() }), ofMail)).toBeNull();
      expect(engine.covering(given({ ...mail("a"), ...notes("2") }), ofNotes)).toBeNull();
      // It is not for a server of that name that is not the connection.
      expect(engine.covering(given(notes()), ofMail)).toBeNull();
      change(at, "mail", { ...mail("b"), ...notes() });
      expect(tools(kept)).toEqual(["WebFetch", ofNotes.tool].sort());
      for (const request of [ofNotes, fetching]) expect(engine.covering(given({ ...mail("b"), ...notes() }), request)).not.toBeNull();
      change(at, "notes", mail("b"));
      expect(tools(kept)).toEqual(["WebFetch"]);
    });

    it("counts for each connection a whole tool was allowed for, until that one is another", () => {
      const at = fixture();
      const { kept, engine } = at;
      const all = { ...mail("a"), ...notes() };
      at.state.now = all;
      const from = (server: string) => asked("ReadFromServer", { input: { server, uri: "a" } });
      pick(engine, given(all), from("mail"), everyUse("ReadFromServer"), "r1");
      expect(engine.covering(given(all), from("notes"))).toBeNull();
      pick(engine, given(all), from("notes"), everyUse("ReadFromServer"), "r2");
      expect(kept.list()).toHaveLength(1);
      expect(engine.covering(given(all), from("mail"))).not.toBeNull();
      change(at, "mail", { ...mail("b"), ...notes() });
      expect(engine.covering(given({ ...mail("b"), ...notes() }), from("mail"))).toBeNull();
      expect(engine.covering(given({ ...mail("b"), ...notes() }), from("notes"))).not.toBeNull();
    });

    it("counts for what may be any connection's while each of them was there and is the same", () => {
      const at = fixture();
      const { kept, engine } = at;
      const all = { ...mail("a"), ...notes() };
      at.state.now = all;
      pick(engine, given(all), label, THIS_ACTION, "r1", "k");
      const covered = (custom: Given) => engine.covering(given(custom), label) !== null;
      expect(covered({ ...mail("a"), ...notes() })).toBe(true);
      // left out for a turn, and there again
      expect([covered(notes()), covered(undefined), covered(all)]).toEqual([true, true, true]);
      expect(covered({ ...mail("b"), ...notes() })).toBe(false);
      expect(covered({ ...all, extra: { command: "node", args: [], env: {} } })).toBe(false);
      // Taken away for good: it still counts for the others.
      change(at, "mail", notes());
      expect([kept.list().length, covered(notes())]).toEqual([1, true]);
      // Another in its place: it counts no more, and is not listed.
      change(at, "mail", { ...mail("b"), ...notes() });
      expect(kept.list()).toEqual([]);
    });

    it("is one answer when it was given again for one more connection", () => {
      const at = fixture();
      const { kept, engine } = at;
      at.state.now = { ...mail("a"), ...notes() };
      pick(engine, given(mail("a")), label, THIS_ACTION, "r1", "k");
      pick(engine, given(notes()), label, THIS_ACTION, "r2", "k");
      expect(kept.list()).toMatchObject([{ given: { requestId: "r2" } }]);
      expect(engine.covering(given({ ...mail("a"), ...notes() }), label)).not.toBeNull();
    });

    it("is not asked for again for a command, whatever connections come and go", () => {
      const at = fixture();
      const command = asked("shell", { names: ["shell"], server: null, input: { command: "npm test" }, folder: tmpdir(), keys: ["k"] });
      at.state.now = mail("a");
      pick(at.engine, given(mail("a")), command, THIS_ACTION, "r1", "k");
      change(at, "mail", { ...mail("b"), ...notes() });
      expect(at.engine.covering(given({ ...mail("b"), ...notes() }), command)).not.toBeNull();
    });

    it.each([["what names it", ways[0]![1], mail("b")], ["what names it, when it was removed", ways[0]![1], {}], ["what may be any's", label, mail("b")]])(
      "is not filed when that changed while its card was open (%s)", (_which, request, now) => {
        const at = fixture();
        const { kept, engine } = at;
        at.state.now = mail("a");
        for (const [choice, id] of [[THIS_ACTION, "r1"], [agentsOwn, "r2"]] as const) {
          at.state.now = mail("a");
          const [offered] = engine.offers(given(mail("a")), request, [choice]);
          change(at, "mail", now);
          engine.keep(given(mail("a")), request, offered!, id, request.keys[0]);
          // What the agent holds is still said to be there, and not repeated.
          expect(kept.list().map(({ heldBy, active }) => [heldBy, active])).toEqual(choice === agentsOwn ? [["agent", false]] : []);
        }
        // Given again for the one that is there now, it counts for that one.
        at.state.now = mail("b");
        pick(engine, given(mail("b")), request, THIS_ACTION, "r3", request.keys[0]);
        expect(engine.covering(given(mail("b")), request)).toMatchObject({ given: { requestId: "r3" } });
      });

    it("is not repeated here either when the agent holds it", () => {
      const at = fixture();
      at.state.now = mail("a");
      pick(at.engine, given(mail("a")), ways[0]![1], agentsOwn, "r1", "k");
      change(at, "mail", mail("b"));
      expect(at.kept.list()).toMatchObject([{ heldBy: "agent", active: false }]);
    });
  });

  it("keeps listing one the agent holds, which Hattera stops repeating but cannot remove", () => {
    const { kept, engine, state } = fixture("auto");
    const shell = asked("shell", { input: { command: "ls" }, folder: tmpdir(), keys: ["op"] });
    pick(engine, turn, shell, agentsOwn, "r1", "op");
    expect(engine.covering(turn, shell)).not.toBeNull();
    expect(kept.remove(kept.list()[0]!.id)).toBe(false);
    state.level = "ask"; kept.levelsChanged();
    expect(engine.covering(turn, shell)).toBeNull();
    expect(kept.list()).toMatchObject([{ heldBy: "agent", active: false }]);
    // picked again it is one entry, not two
    pick(engine, turn, shell, agentsOwn, "r2", "op");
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
    pick(engine, turn, asked("WebFetch"), everyUse("WebFetch"), "r1");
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
    pick(engine, turn, asked("WebFetch"), everyUse("WebFetch"), "r1");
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
    // the temp folder as the system names it (on Windows maybe by a short
    // name), and by its path on disk, which is what a person is shown
    let given = "", root = "";
    beforeAll(() => {
      given = mkdtempSync(join(tmpdir(), "omb-suggest-"));
      root = pathOnDisk(given);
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
        pick(engine, turn, request, choice(), "r1", match);
        expect(engine.covering(turn, request)).not.toBeNull();
        swap();
        expect(engine.covering(turn, request)).toBeNull();
        // still listed, and a new yes takes its place
        expect(kept.list()).toHaveLength(1);
        pick(engine, turn, request, choice(), "r2", match);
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
      pick(engine, turn, request, { id: "f", scope: { kind: "folder-edits", folder }, lasts: "conversation" }, "r1", "folder:later");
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
      const data = join(root, "work", "data");
      mkdirSync(data, { recursive: true });
      const { engine } = fixture("ask", dataFolderGuard({ dataFolders: [data] }));
      const folder: LastingAllow = { id: "f", scope: { kind: "folder-edits", folder: join(root, "work"), visibleOnly: true }, lasts: "conversation" };
      const edit = (file_path: string) => asked("Write", { input: { file_path: join(root, "work", file_path) } });
      pick(engine, turn, edit("src/a.ts"), folder, "r1");
      expect(engine.covering(turn, edit("src/b.ts"))).not.toBeNull();
      expect(engine.covering(turn, edit("data/config.json"))).toBeNull();
      expect(engine.offers(turn, edit("data/config.json"), [THIS_ACTION, folder])).toEqual([]);
      // an engine that asks for the folder itself, with the data folder inside
      expect(engine.offers(turn, asked("edit"), [folder])).toEqual([]);
    });
    it("no kept answer of any kind answers what the guard does not call free", () => {
      const data = join(root, "work", "data"), box = join(root, "box"), at = join(box, "place");
      mkdirSync(at, { recursive: true });
      const { kept, engine } = fixture("ask", dataFolderGuard({ dataFolders: [data] }));
      const write = asked("Write", { input: { file_path: join(at, "x.json"), content: "{}" }, keys: ["w"] });
      const read = asked("Bash", { input: { command: "cat place/x.json" }, folder: box, keys: ["b"] });
      const unplaced = asked("Bash", { input: { command: "cat $WHERE/x.json" }, folder: box, keys: ["u"] });
      pick(engine, turn, write, THIS_ACTION, "r1", "w");
      pick(engine, turn, write, everyUse("Write"), "r2");
      pick(engine, turn, write, agentsOwn, "r3", "a");
      pick(engine, turn, read, THIS_ACTION, "r4", "b");
      pick(engine, turn, read, { id: "p", scope: { kind: "command-prefix", prefix: "cat" }, lasts: "conversation" }, "r5");
      const again = { ...write, keys: ["w", "a"] };
      expect(engine.covering(turn, again)).not.toBeNull();
      expect(engine.covering(turn, read)).not.toBeNull();
      const all = kept.list().length;
      expect(all).toBe(5);
      rmSync(at, { recursive: true });
      symlinkSync(data, at);
      expect(engine.covering(turn, again)).toBeNull();
      expect(engine.covering(turn, read)).toBeNull();
      expect(engine.offers(turn, write, [THIS_ACTION, everyUse("Write")])).toEqual([]);
      // nor what a request writes where it cannot be told
      expect(engine.covering(turn, asked("Write", { input: { file_path: "x.json" } }))).toBeNull();
      expect(engine.offers(turn, unplaced, [THIS_ACTION])).toMatchObject([THIS_ACTION]); // its folder holds nothing to protect
      rmSync(at);
    });
    it("a file tool's exact action is for the place it had on the card, also where the guard protects nothing", () => {
      const at = join(root, "spot"), other = join(root, "elsewhere");
      mkdirSync(other, { recursive: true });
      const write = asked("Write", { input: { file_path: join(at, "sub", "x.txt") }, keys: ["k"] });
      for (const how of ["link", "folder"]) {
        for (const scope of [THIS_ACTION, agentsOwn]) {
          for (const name of [at, `${at}-before`]) rmSync(name, { recursive: true, force: true });
          mkdirSync(at);
          const { kept, engine } = fixture();
          pick(engine, turn, write, scope, "r1", "k");
          // what it makes does not end it
          mkdirSync(join(at, "sub"));
          writeFileSync(join(at, "sub", "x.txt"), "x");
          expect(engine.covering(turn, write), how).not.toBeNull();
          renameSync(at, `${at}-before`);
          if (how === "link") symlinkSync(other, at);
          else mkdirSync(at);
          expect(engine.covering(turn, write), how).toBeNull();
          // the owner sees that; what the agent holds is the agent's to say
          expect(kept.list()).toMatchObject([{ applies: scope === agentsOwn, active: true }]);
        }
      }
    });
    it("knows the file a tool names by the file itself", () => {
      const file = join(root, "work", "src", "known.ts");
      writeFileSync(file, "x");
      const read = asked("Read", { input: { file_path: file }, keys: ["r"] });
      const { engine } = fixture();
      pick(engine, turn, read, THIS_ACTION, "r1", "r");
      expect(engine.covering(turn, read)).not.toBeNull();
      writeFileSync(`${file}.new`, "y");
      renameSync(`${file}.new`, file);
      expect(engine.covering(turn, read)).toBeNull();
    });
    it("names a folder by its path on disk on the card, in the store and in the list", () => {
      const link = join(root, "shortcut");
      symlinkSync(join(root, "work"), link);
      const { kept, engine } = fixture();
      const request = asked("edit", { keys: ["folder:l"] });
      const choices = [link, join(given, "work"), join(root, "work")].map((folder): LastingAllow => ({ id: folder, scope: { kind: "folder-edits", folder }, lasts: "conversation" }));
      const offered = engine.offers(turn, request, choices);
      expect(offered.map(({ scope }) => scope)).toEqual([{ kind: "folder-edits", folder: join(root, "work") }]);
      engine.keep(turn, request, offered[0]!, "r1", "folder:l");
      expect(kept.list()).toMatchObject([{ covers: { folder: join(root, "work") }, applies: true }]);
      expect(engine.covering(turn, request)).not.toBeNull();
      // the engine asks by the link's name: once it leads elsewhere, that is another folder
      rmSync(link);
      symlinkSync(join(root, "outside"), link);
      expect(engine.covering(turn, request)).toBeNull();
      expect(kept.list()).toMatchObject([{ applies: false }]);
    });
    it("matches nothing for a choice that no card offered", () => {
      const { kept, engine } = fixture();
      const request = asked("edit", { keys: ["k"] });
      engine.keep(turn, request, { id: "f", scope: work(), lasts: "conversation" }, "r1", "k");
      expect(engine.covering(turn, request)).toBeNull();
      expect(kept.list()).toMatchObject([{ applies: false }]);
      expect(kept.remove(kept.list()[0]!.id)).toBe(true);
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

  describe("a shell command", () => {
    let root = "";
    beforeAll(() => {
      root = pathOnDisk(mkdtempSync(join(tmpdir(), "omb-command-")));
      for (const copy of ["copy-a", "copy-b"]) {
        mkdirSync(join(root, copy, "tools"), { recursive: true });
        writeFileSync(join(root, copy, "tools", "check.js"), copy);
      }
      mkdirSync(join(root, "data", "desk"), { recursive: true });
    });
    afterAll(() => rmSync(root, { recursive: true, force: true }));
    const run = (command: string, folder = "copy-a") => asked("Bash", { input: { command }, folder: join(root, folder), keys: [command] });
    /** Each kind of yes that can cover a command, and the key it is kept by. */
    const kinds = (command: string): Array<[LastingAllow, string?]> => [
      [THIS_ACTION, command], [agentsOwn, command], [everyUse("Bash")], [{ id: "p", scope: { kind: "command-prefix", prefix: command }, lasts: "conversation" }],
    ];

    it("exact or by its first words is for the folder it was given in, the bot and the conversation", () => {
      for (const command of ["npm test", "node tools/check.js"]) {
        for (const [choice, key] of kinds(command)) {
          const { kept, engine } = fixture();
          pick(engine, turn, run(command), choice, "r1", key);
          expect(engine.covering(turn, run(command)), choice.scope.kind).not.toBeNull();
          // a yes for the whole tool is for the tool, wherever it runs
          expect(engine.covering(turn, run(command, "copy-b")) !== null, choice.scope.kind).toBe(choice.scope.kind === "tool");
          if (choice.scope.kind !== "tool") {
            pick(engine, turn, run(command, "copy-b"), choice, "r2", key);
            expect(engine.covering(turn, run(command, "copy-b"))?.given.requestId).toBe("r2");
            expect(engine.covering(turn, run(command))?.given.requestId).toBe("r1");
            expect(kept.list()).toHaveLength(2);
            kept.list().slice(1).forEach(({ id }) => kept.remove(id));
          }
          expect(engine.covering({ ...turn, botId: "pepper" }, run(command)), choice.scope.kind).toBeNull();
          expect(engine.covering({ ...turn, threadId: "t2" }, run(command)), choice.scope.kind).toBeNull();
          expect(kept.list()[0]).toMatchObject({ applies: true });
        }
      }
    });
    /** A guard that counts how often it is asked for. */
    const counted = () => {
      const guard = dataFolderGuard({ dataFolders: [join(root, "data")] });
      const kept = new KeptAnswers();
      let calls = 0;
      kept.bind({ levelOf: () => "ask", log: () => undefined, folders: () => { calls += 1; return guard; }, connectionNow: () => undefined });
      return { engine: kept.forEngine("x"), asks: () => calls };
    };
    it("is judged by the guard in any form and under any tool's name", () => {
      const secret = join(root, "data", "secret.json");
      const folder = join(root, "copy-a");
      const forms: Array<[string, (file: string) => Record<string, unknown>]> = [
        ["PowerShell", (file) => ({ command: `Get-Content ${file}` })],
        ["Monitor", (file) => ({ command: `tail -f ${file}`, description: "watch" })],
        ["mcp__box__run", (file) => ({ cmd: `cat ${file}` })],
        ["mcp__box__run", (file) => ({ command: "cat", args: [file] })],
        ["mcp__box__run", (file) => ({ steps: { job: { commands: ["ls", `cat ${file}`] } } })],
        ["shell", (file) => ({ command: ["cat", file] })],
        ["shell", (file) => ({ command: ["bash", "-lc", `cat ${file}`] })],
        ["Bash", (file) => ({ command: `bash -c 'cat ${file}'` })],
        ["other", (file) => ({ command: `cat ${file}` })],
      ];
      for (const [tool, input] of forms) {
        // with "/" on Windows too: outside quotes a shell takes a "\\" for its own
        const request = (file: string) => asked(tool, { input: input(file.replaceAll("\\", "/")), folder, keys: [file] });
        const label = `${tool} ${JSON.stringify(input("x"))}`;
        const { engine, asks } = counted();
        // given on a harmless call
        pick(engine, turn, request(join(folder, "a.txt")), everyUse(tool), "r1");
        expect(engine.covering(turn, request(join(folder, "b.txt"))), label).not.toBeNull();
        const before = asks();
        expect(engine.covering(turn, request(secret)), label).toBeNull();
        expect(asks(), label).toBeGreaterThan(before);
        expect(engine.offers(turn, request(secret), [THIS_ACTION]), label).toEqual([]);
      }
    });
    it("is not covered when it cannot be read, or nobody says where it runs", () => {
      const { engine } = counted();
      const folder = join(root, "copy-a");
      pick(engine, turn, run("ls"), everyUse("Bash"), "r1");
      for (const request of [asked("Bash", { input: {}, folder }), asked("Bash", { input: { command: 7 }, folder }), asked("Bash", { input: { command: ["ls", 7] }, folder }),
        asked("Bash", { input: { command: "ls" } })]) expect(engine.covering(turn, request), JSON.stringify(request.input)).toBeNull();
      // a folder the input names is where it may run
      expect(engine.covering(turn, asked("Bash", { input: { command: "cat x.json", workdir: join(root, "data") }, folder }))).toBeNull();
      const elsewhere = (workdir: string) => asked("Bash", { input: { command: "ls data/secret.json", workdir }, folder });
      expect(engine.covering(turn, elsewhere(folder))).not.toBeNull();
      expect(engine.covering(turn, elsewhere(root))).toBeNull();
    });
    it("is judged from the folder its input names, in whatever field and however it is written", () => {
      const folder = join(root, "copy-a");
      symlinkSync(join(root, "data"), join(folder, "elsewhere"));
      const { engine } = counted();
      for (const tool of ["Bash", "mcp__box__run"]) {
        const at = (field: string, where: string) => asked(tool, { input: { command: "cat secret.json", [field]: where }, folder });
        pick(engine, turn, at("cwd", folder), everyUse(tool), "r1");
        for (const field of ["cwd", "workdir", "working_directory", "workingDirectory", "directory", "dir", "startIn"]) {
          for (const where of ["elsewhere", "./elsewhere", "tools/../elsewhere", join(folder, "elsewhere")]) expect(engine.covering(turn, at(field, where)), `${tool} ${field} ${where}`).toBeNull();
          for (const where of ["tools", "./tools", join(folder, "tools")]) expect(engine.covering(turn, at(field, where)), `${tool} ${field} ${where}`).not.toBeNull();
        }
      }
      rmSync(join(folder, "elsewhere"));
    });
    it("is not covered with a protected path inside a longer text", () => {
      const folder = join(root, "copy-a");
      const texts: Array<[string, (file: string) => Record<string, unknown>]> = [
        ["Bash", (file) => ({ command: `python3 -c 'print(open("${file}").read())'` })],
        ["Bash", (file) => ({ command: `node -e "require('fs').readFileSync('${file}')"` })],
        ["Bash", (file) => ({ command: `eval 'cat ${file}'` })],
        ["Bash", (file) => ({ command: `echo 'cat ${file}' | sh` })],
        ["mcp__box__python", (file) => ({ code: `x = 1\nopen('${file}')` })],
        ["mcp__box__python", (file) => ({ cells: [{ text: `see file://${file}, then` }] })],
      ];
      for (const [tool, input] of texts) {
        const request = (file: string) => asked(tool, { input: input(file.replaceAll("\\", "/")), folder });
        const { engine } = counted();
        pick(engine, turn, request(join(folder, "a.txt")), everyUse(tool), "r1");
        expect(engine.covering(turn, request(join(folder, "b.txt"))), JSON.stringify(input("x"))).not.toBeNull();
        expect(engine.covering(turn, request(join(root, "data", "secret.json"))), JSON.stringify(input("x"))).toBeNull();
      }
    });
    it("leaves a connected app's text that mentions an ordinary path coverable", () => {
      const { engine } = counted();
      const request = (text: string) => asked("mcp__composio__NOTION_CREATE_PAGE", { input: { title: "Notes", text }, folder: join(root, "copy-a") });
      pick(engine, turn, request("hello"), everyUse("mcp__composio__NOTION_CREATE_PAGE"), "r1");
      for (const text of ["Logs are in /var/log/app.log, see https://example.com/a/b and ~/notes.", "and/or", "Run ../x/../y from $WHERE/z"]) expect(engine.covering(turn, request(text)), text).not.toBeNull();
      expect(engine.covering(turn, request(`Attach ${join(root, "data", "secret.json").replaceAll("\\", "/")} here`))).toBeNull();
      expect(engine.covering(turn, request(Array.from({ length: 200_000 }, (_, at) => `/x${at}`).join(" ")))).toBeNull();
    });
    it("says on the choice that a request carries a command, whatever the tool is called", () => {
      const { engine } = counted();
      const offered = (tool: string, input: Record<string, unknown>) => engine.offers(turn, asked(tool, { input, folder: join(root, "copy-a") }), [THIS_ACTION]);
      for (const tool of ["Bash", "PowerShell", "Monitor", "mcp__box__run"]) expect(offered(tool, { command: "ls" }), tool).toEqual([{ ...THIS_ACTION, forCommand: true }]);
      expect(offered("WebFetch", { url: "https://example.com" })).toEqual([THIS_ACTION]);
    });
    it("leaves a tool with nothing local in its input coverable, once the guard was asked", () => {
      const { engine, asks } = counted();
      const request = asked("mcp__composio__NOTION_SEARCH", { input: { query: "and/or", filter: { page: 2 } }, folder: join(root, "copy-a") });
      pick(engine, turn, request, everyUse(request.tool), "r1");
      const before = asks();
      expect(engine.covering(turn, request)).not.toBeNull();
      expect(asks()).toBeGreaterThan(before);
    });
    it("is not covered where the guard protects or cannot read, whatever was kept", () => {
      const guard = dataFolderGuard({ dataFolders: [join(root, "data")], desks: [join(root, "data", "desk")] });
      const command = "cat $WHERE/x.json";
      for (const [choice, key] of kinds(command)) {
        const { engine } = fixture("ask", guard);
        // kept where the command is free to run
        pick(engine, turn, run(command), choice, "r1", key);
        const covered = (folder: string) => engine.covering(turn, run(command, folder)) !== null;
        // the store reads a prefix as one plain command, so "$" is never covered by one
        expect(covered("copy-a"), choice.scope.kind).toBe(choice.scope.kind !== "command-prefix");
        expect(placeCommand(command, join(root, "data"), guard).place).toBe("protected");
        expect(covered("data"), choice.scope.kind).toBe(false);
        expect(placeCommand(command, join(root, "data", "desk"), guard).place).toBe("unknown");
        expect(covered(join("data", "desk")), choice.scope.kind).toBe(false);
      }
      const { engine } = fixture("ask", guard);
      pick(engine, turn, run("cat x.json"), { id: "p", scope: { kind: "command-prefix", prefix: "cat" }, lasts: "conversation" }, "r1");
      expect(engine.covering(turn, run("cat x.json"))).not.toBeNull();
      expect(engine.covering(turn, run("cat x.json", "data"))).toBeNull();
      expect(engine.covering(turn, run("cat ../data/x.json"))).toBeNull();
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
