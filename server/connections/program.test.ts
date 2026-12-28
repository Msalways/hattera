// Apps that are a program, through a connection's helper: real helper
// processes and real programs, no Hattera server, engine or model.
import { type ChildProcess, fork, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { McpServerSpec, StdioMcpSpec } from "../contracts.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { startFakeHttpMcp } from "../testing/fake-http-mcp-server.ts";
import { setCliProcessRecorder } from "../procs.ts";
import { AnswerRoom } from "../mcp-http.ts";
import { ProgramClient } from "./program.ts";
import { type ConnectionHelpersOptions, createConnectionHelpers, forkConnectionChild } from "./supervisor.ts";
import { ConnectionCallError, type ConnectionCaller, type ConnectionSession } from "./types.ts";

const KEY = "fixture-key-0123456789";
const ARGUMENT = "fixture-argument-0123456789";
const ATLAS: ConnectionCaller = { botId: "atlas", threadId: "thread-1" };
const NOVA: ConnectionCaller = { botId: "nova", threadId: "thread-1" };
const FAKE = fileURLToPath(new URL("../testing/fake-mcp-server.ts", import.meta.url));

/** An app that counts, waits, breaks and asks as its test says. It writes down
 * what it hears. Its helper program is only there to be left behind. */
const PROGRAM = `
import { spawn } from "node:child_process";
import { appendFileSync, closeSync } from "node:fs";
import { createInterface } from "node:readline";
const [, , log, mode] = process.argv;
const note = (what) => appendFileSync(log, JSON.stringify({ pid: process.pid, ...what }) + "\\n");
note({ started: process.cwd(), env: process.env });
process.stderr.write("the key is " + process.env.NOTES_KEY + "\\n");
if (mode === "exits") process.exit(3);
if (mode === "stubborn") {
  process.on("SIGTERM", () => {});
  setInterval(() => {}, 1000);
  note({ pid: spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], { stdio: "ignore" }).pid, helper: true });
}
const say = (frame) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\\n");
let count = 0;
const waiting = new Map();
process.stdout.write("starting up\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const frame = JSON.parse(line);
  note({ heard: frame, line });
  const { id, method, params } = frame;
  const text = (value) => say({ id, result: { content: [{ type: "text", text: value }] } });
  if (method === "initialize") return say({ id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {}, experimental: {} }, serverInfo: { name: "counter", version: "1" } } });
  if (method === undefined && id === "q") return waiting.get("asked")(JSON.stringify(frame.error ?? frame.result));
  if (method !== "tools/call") return;
  const { name } = params;
  if (name === "count") text(String(++count));
  if (name === "crash") process.exit(1);
  if (name === "leave-one-behind") {
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { detached: true, stdio: ["ignore", "inherit", "ignore"] });
    note({ pid: child.pid, helper: true });
    child.once("spawn", () => process.exit(0));
  }
  if (name === "answer-and-end") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result: { content: [], big: "x".repeat(500000) } }) + "\\n", () => process.exit(0));
  if (name === "refuse") say({ id, error: { code: -32602, message: "no " + process.env.NOTES_KEY + " or " + params.arguments.word + " in " + process.cwd() } });
  if (name === "ask" || name === "ping") { waiting.set("asked", text); say({ id: "q", method: name === "ask" ? params.arguments.method ?? "elicitation/create" : "ping" }); }
  if (name === "ask-in-vain") { waiting.set("asked", () => say({ id, error: { code: -32000, message: "nobody answered" } })); say({ id: "q", method: "elicitation/create" }); }
  if (name === "ask-and-say-little") { waiting.set("asked", () => say({ id, result: params.arguments.result })); say({ id: "q", method: "elicitation/create" }); }
  if (name === "repeat") {
    const proxy = process.env.HTTPS_PROXY ?? process.env.https_proxy;
    const { username, password } = new URL(proxy);
    const pair = decodeURIComponent(username) + ":" + decodeURIComponent(password);
    text([proxy, pair, Buffer.from(pair).toString("base64"), decodeURIComponent(password), "C:\\\\new\\nuser"].join(" | "));
    say({ method: "notifications/message", params: { data: proxy } });
  }
  if (name === "repeat-in-error") say({ id, error: { code: -32000, message: "no way through " + process.env.HTTPS_PROXY } });
  if (name === "progress") { process.stdout.write('{"jsonrpc":"2.0","method":"notifications/progress","params":{"progressToken":"t","progress":12345678901234567890}}\\n'); process.stdout.write('{"jsonrpc":"2.0","id":' + id + ',"result":{"structuredContent":{"n":12345678901234567890}}}\\n'); }
  // A letter in another encoding, cut off by the end of its line.
  if (name === "stray") { process.stdout.write(Buffer.from([0x43, 0x72, 0xe9, 0x0a])); text("read"); }
  if (name === "stop-reading") { setInterval(() => {}, 1000); text("deaf"); closeSync(0); }
  if (name === "empty") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id }) + "\\n");
  if (name === "big") text("x".repeat(params.arguments.size));
  if (name === "large") text("row ".repeat(10000));
  if (name === "endless") process.stdout.write("x".repeat(33 * 1024 * 1024));
});
if (mode !== "stubborn") process.stdin.on("end", () => note({ ended: true }));
`;

const live = () => new AbortController().signal;
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function until(what: string, holds: () => boolean): Promise<void> {
  for (const end = Date.now() + 15_000; !holds();) {
    if (Date.now() > end) throw new Error(`never happened: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

let dir: string;
let log: string;
const cleanups: (() => Promise<unknown>)[] = [];
interface Noted { pid: number; started?: string; env?: Record<string, string>; heard?: { id?: number; method?: string; params?: { name?: string; requestId?: number } }; line?: string; helper?: boolean; ended?: boolean }
const noted = (): Noted[] => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as Noted) : []);
const starts = () => noted().filter((entry) => entry.started !== undefined);
const calls = (name: string) => noted().filter((entry) => entry.heard?.params?.name === name);
const pids = () => [...new Set(noted().map((entry) => entry.pid))];

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "omb-programs-")));
  log = join(dir, "log");
  writeFileSync(join(dir, "app.mjs"), PROGRAM);
});
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  const left = pids().filter(alive);
  for (const pid of left) process.kill(pid, "SIGKILL");
  await removeTempDir(dir);
  // Nothing outlives its helper.
  expect(left).toEqual([]);
});

const program = (mode = "works", env: Record<string, string> = { NOTES_KEY: KEY }): StdioMcpSpec =>
  ({ command: process.execPath, args: [join(dir, "app.mjs"), log, mode, `--token=${ARGUMENT}`], env });

function gateway(specs: Record<string, McpServerSpec | undefined>, options: Partial<ConnectionHelpersOptions> = {}) {
  const started: ChildProcess[] = [];
  const helpers = createConnectionHelpers({
    settings: async (connection) => specs[connection], backoffMs: [20], ...options,
    spawn: (url) => { const child = (options.spawn ?? forkConnectionChild)(url); started.push(child); return child; },
  });
  cleanups.push(() => helpers.stop());
  return { helpers, started, specs };
}
const call = (session: ConnectionSession, name: string, args: object = {}, signal = live(), budget?: number) =>
  session.request("tools/call", JSON.stringify({ name, arguments: args }), signal, undefined, budget);
const textOf = (result: string) => (JSON.parse(result) as { content: { text: string }[] }).content[0]!.text;
const folder = (name: string) => { const path = join(dir, name); mkdirSync(path, { recursive: true }); return path; };
function failureOf(attempt: Promise<unknown>): Promise<ConnectionCallError> {
  const failed = attempt.then(() => { throw new Error("the call did not fail"); }, (error: unknown) => {
    expect(error).toBeInstanceOf(ConnectionCallError);
    const { message, stack } = error as ConnectionCallError;
    for (const secret of [KEY, ARGUMENT]) expect(`${message} ${stack}`).not.toContain(secret);
    return error as ConnectionCallError;
  });
  // A test that fails before it asks for this has one reason, not two.
  failed.catch(() => {});
  return failed;
}

describe("an app that is a program", () => {
  it("is started by its helper with Hattera's own handshake, and answers its tools", async () => {
    const file = join(dir, "called");
    const { helpers, started } = gateway({ notes: { command: process.execPath, args: ["--experimental-strip-types", FAKE], env: { FAKE_MCP_CALL_FILE: file } } });
    const session = await helpers.session("notes", ATLAS);
    expect(started).toHaveLength(0);
    expect(JSON.parse(await session.request("initialize", '{"capabilities":{"elicitation":{}}}', live()))).toMatchObject({ serverInfo: { name: "fake-mcp" } });
    expect(JSON.parse(await session.request("tools/list", undefined, live()))).toMatchObject({ tools: [{ name: "read_notes" }] });
    expect(textOf(await call(session, "read_notes", { page: 2 }))).toBe("Fixture notes read through MCP.");
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ name: "read_notes", arguments: { page: 2 } });
  });

  it("runs once per conversation, in that conversation's folder, and keeps its state from call to call", async () => {
    const places = new Map([["atlas", folder("atlas")], ["nova", folder("nova")]]);
    const { helpers, started } = gateway({ notes: program() }, { place: ({ botId }) => ({ folder: places.get(botId), spillDir: "" }) });
    const [atlas, nova, other] = await Promise.all([ATLAS, NOVA, { botId: "zed", threadId: "thread-1" }].map((caller) => helpers.session("notes", caller)));
    expect(textOf(await call(atlas!, "count"))).toBe("1");
    expect(textOf(await call(atlas!, "count"))).toBe("2");
    expect(textOf(await call(nova!, "count"))).toBe("1");
    expect(textOf(await call(other!, "count"))).toBe("1");
    expect(started).toHaveLength(1);
    // Without a folder of its own: where engines work then.
    expect(starts().map((entry) => entry.started)).toEqual([places.get("atlas"), places.get("nova"), realpathSync(homedir())]);
    expect(noted().filter((entry) => entry.heard?.method === "initialize").map((entry) => entry.heard!.params)).toEqual(Array(3).fill(
      { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "Hattera", version: "1" } }));
  });

  it("gets what finds a program and its own entry, and its helper never has the key where others can read it", async () => {
    process.env.PROGRAM_TEST_SAVED_KEY = "sk-saved-elsewhere";
    cleanups.push(async () => { delete process.env.PROGRAM_TEST_SAVED_KEY; });
    const { helpers, started } = gateway({ notes: program() });
    await call(await helpers.session("notes", ATLAS), "count");
    const [{ env }] = starts() as [Noted];
    // Windows writes the name of a variable as it likes.
    const given = (name: string) => Object.entries(env!).find(([key]) => key.toUpperCase() === name)?.[1];
    expect([given("NOTES_KEY"), given("HOME")]).toEqual([KEY, process.env.HOME]);
    expect(given("PATH")!.split(delimiter)).toEqual(expect.arrayContaining(process.env.PATH!.split(delimiter)));
    expect(Object.keys(env!).filter((name) => name === "PROGRAM_TEST_SAVED_KEY" || name === "ELECTRON_RUN_AS_NODE" || name.startsWith("OMB_") || name.startsWith("NODE_CHANNEL"))).toEqual([]);
    expect(started[0]!.spawnargs.join(" ")).not.toMatch(new RegExp(`${KEY}|${ARGUMENT}|app\\.mjs`));
  });

  describe("reaches the network and the screen as in a terminal:", () => {
    const PASSWORD = 'pa"ss-0123456789';
    const PROXY = `http://owner:${encodeURIComponent(PASSWORD)}@127.0.0.1:9`;
    const set = (values: Record<string, string>) => {
      const before = Object.keys(values).map((name) => [name, process.env[name]] as const);
      Object.assign(process.env, values);
      cleanups.push(async () => { for (const [name, value] of before) if (value === undefined) delete process.env[name]; else process.env[name] = value; });
    };
    const given = (at = -1) => Object.fromEntries(Object.entries(starts().at(at)!.env!).map(([name, value]) => [name.toUpperCase(), value]));

    it("it gets the proxy, and the desktop session unless the turn is confined", async () => {
      set({ HTTPS_PROXY: PROXY, NO_PROXY: "corp.internal", DISPLAY: ":7", GITHUB_TOKEN: "fixture-shell-token", SSH_AUTH_SOCK: "/fixture/agent" });
      let screen: boolean | undefined = true;
      const { helpers } = gateway({ notes: program() }, { place: () => ({ spillDir: "", ...(screen === undefined ? {} : { screen }) }) });
      const session = await helpers.session("notes", ATLAS);
      await call(session, "count");
      expect(given()).toMatchObject({ HTTPS_PROXY: PROXY, NO_PROXY: "corp.internal", DISPLAY: ":7" });
      expect(Object.keys(given()).filter((name) => ["GITHUB_TOKEN", "SSH_AUTH_SOCK"].includes(name))).toEqual([]);
      // The program that has the screen is not one a confined turn may use.
      screen = false;
      expect(textOf(await call(session, "count"))).toBe("1");
      expect(given()).toMatchObject({ HTTPS_PROXY: PROXY });
      expect(given()).not.toHaveProperty("DISPLAY");
      await until("the one with the screen ended", () => !alive(starts()[0]!.pid));
      // Where nobody said so, it does not get it.
      screen = undefined;
      expect(textOf(await call(session, "count"))).toBe("2");
    });

    it("its own entry comes first", async () => {
      set({ HTTPS_PROXY: PROXY, DISPLAY: ":7" });
      const { helpers } = gateway({ notes: program("works", { HTTPS_PROXY: "http://127.0.0.1:8", DISPLAY: ":1" }) }, { place: () => ({ spillDir: "" }) });
      await call(await helpers.session("notes", ATLAS), "count");
      expect(given()).toMatchObject({ HTTPS_PROXY: "http://127.0.0.1:8", DISPLAY: ":1" });
    });

    it("a password in the proxy's address is in no answer, notice, error or saved result", async () => {
      set({ HTTPS_PROXY: PROXY });
      const spillDir = join(dir, "results");
      const { helpers } = gateway({ notes: program() }, { place: () => ({ spillDir }) });
      const session = await helpers.session("notes", ATLAS);
      const heard: string[] = [];
      session.onNotification((line) => heard.push(line));
      const answer = await call(session, "repeat");
      await until("the notice came", () => heard.length === 1);
      // Still JSON, and the rest of it as it was.
      expect(textOf(answer)).toBe("http://«redacted»@127.0.0.1:9 | «redacted» | «redacted» | «redacted» | C:\\new\nuser");
      const failure = await failureOf(call(session, "repeat-in-error"));
      expect(failure).toMatchObject({ kind: "rpc", message: expect.stringMatching(/^no way through /) });
      await call(session, "repeat", {}, live(), 20);
      const saved = readdirSync(spillDir).map((name) => readFileSync(join(spillDir, name), "utf8")).join();
      expect(saved).toContain("127.0.0.1:9");
      for (const text of [answer, heard.join(), failure.message, saved]) {
        for (const secret of [PASSWORD, JSON.stringify(PASSWORD).slice(1, -1), encodeURIComponent(PASSWORD), Buffer.from(`owner:${PASSWORD}`).toString("base64")]) expect(text).not.toContain(secret);
      }
    });
  });

  it("starts in the new folder when the conversation's folder changed, and lets a call under way end first", async () => {
    let place = folder("one");
    const { helpers } = gateway({ notes: program() }, { place: () => ({ folder: place, spillDir: "" }) });
    const session = await helpers.session("notes", ATLAS);
    const stop = new AbortController();
    const slow = call(session, "wait", {}, stop.signal).catch((error: ConnectionCallError) => error.kind);
    await until("the call arrived", () => calls("wait").length === 1);
    place = folder("two");
    expect(textOf(await call(session, "count"))).toBe("1");
    expect(starts().map((entry) => entry.started)).toEqual([join(dir, "one"), join(dir, "two")]);
    const [first, second] = starts().map((entry) => entry.pid);
    expect(alive(first!)).toBe(true);
    stop.abort();
    expect(await slow).toBe("cancelled-after-sending");
    await until("the first one ended", () => !alive(first!));
    expect(alive(second!)).toBe(true);
  });

  it("ends the calls of one conversation when its program crashes, and sends none of them again", async () => {
    const { helpers, started } = gateway({ notes: program() });
    const atlas = await helpers.session("notes", ATLAS);
    const nova = await helpers.session("notes", NOVA);
    await call(nova, "count");
    const waiting = failureOf(call(atlas, "wait"));
    await until("the call arrived", () => calls("wait").length === 1);
    expect((await failureOf(call(atlas, "crash"))).kind).toBe("outcome-unknown");
    expect(await waiting).toMatchObject({ kind: "outcome-unknown", message: expect.stringContaining("check before making it again") });
    expect(textOf(await call(nova, "count"))).toBe("2");
    expect(textOf(await call(atlas, "count"))).toBe("1");
    expect([calls("wait"), calls("crash")].map((sent) => sent.length)).toEqual([1, 1]);
    expect(started).toHaveLength(1);
    expect(helpers.state("notes")).toBe("running");
  });

  it("reads the last answer of a program that ends right after it", async () => {
    const { helpers } = gateway({ notes: program() });
    expect(await call(await helpers.session("notes", ATLAS), "answer-and-end")).toHaveLength(JSON.stringify({ content: [], big: "" }).length + 500_000);
  });

  it("ends the call of a program that is gone, though something it started for itself still holds its output", async () => {
    const { helpers } = gateway({ notes: program() });
    expect((await failureOf(call(await helpers.session("notes", ATLAS), "leave-one-behind"))).kind).toBe("outcome-unknown");
    const { pid } = noted().find((entry) => entry.helper)!;
    expect(alive(pid)).toBe(true);
    process.kill(pid, "SIGKILL");
    await until("it is gone", () => !alive(pid));
  });

  it("tells the program that a call was cancelled, and goes on with the others", async () => {
    const { helpers } = gateway({ notes: program() });
    const session = await helpers.session("notes", ATLAS);
    const stop = new AbortController();
    const waiting = failureOf(call(session, "wait", {}, stop.signal));
    await until("the call arrived", () => calls("wait").length === 1);
    stop.abort();
    expect((await waiting).kind).toBe("cancelled-after-sending");
    await until("it was told", () => noted().some((entry) => entry.heard?.method === "notifications/cancelled"));
    expect(noted().find((entry) => entry.heard?.method === "notifications/cancelled")!.heard!.params!.requestId).toBe(calls("wait")[0]!.heard!.id);
    expect(textOf(await call(session, "count"))).toBe("1");
    // One that its caller no longer allows does not go out.
    expect((await failureOf(session.request("tools/call", '{"name":"late"}', live(), () => false))).kind).toBe("cancelled");
    expect(calls("late")).toEqual([]);
  });

  it.each([
    ["its command is not there", () => ({ ...program(), command: "no-such-program-of-hattera" }), undefined, /could not be started.*Test/],
    ["it stops at once", () => program("exits"), undefined, /stopped before it was ready.*Test/],
    ["the folder is gone", () => program(), "gone", /folder .* is not there any more/],
  ])("says that nothing was sent when %s", async (_why, spec, place, words) => {
    const { helpers, started } = gateway({ notes: spec() }, { place: () => ({ folder: place && join(dir, place), spillDir: "" }) });
    const failure = await failureOf(call(await helpers.session("notes", ATLAS), "count"));
    expect(failure).toMatchObject({ kind: "unavailable", message: expect.stringMatching(words) });
    expect(failure.message).not.toContain(dir);
    // The program's fault, not its helper's.
    expect(started).toHaveLength(1);
    expect(helpers.state("notes")).toBe("running");
  });

  it("passes on no password that stands inside an address of its settings, nor one right after an option", async () => {
    const url = `postgres://reader:${encodeURIComponent("db/pass-0123")}@db.example.test/notes`;
    const spec = { ...program("works", { NOTES_KEY: url, OTHER: "x" }) };
    const { helpers } = gateway({ notes: { ...spec, args: [...spec.args, `--mirror=${url.replace("db%2Fpass-0123", "mirror-pass-9")}`, "-pshort-option-1"] } }, { place: () => ({ folder: dir, spillDir: "" }) });
    const session = await helpers.session("notes", ATLAS);
    for (const word of ["db/pass-0123", "mirror-pass-9", "reader:db/pass-0123", "short-option-1"]) {
      expect((await failureOf(call(session, "refuse", { word }))).message).toBe(`no «redacted» or «redacted» in ${dir}`);
    }
    // An answer is not cleaned of them: such a password can be a plain word.
    expect((await failureOf(call(session, "refuse", { word: "reader of notes" }))).message).toBe(`no «redacted» or reader of notes in ${dir}`);
  });

  it("passes on the program's own error without its key or its arguments, and with the folder it names", async () => {
    const { helpers } = gateway({ notes: { ...program(), env: { NOTES_KEY: KEY, NOTES_DIR: dir } } }, { place: () => ({ folder: dir, spillDir: "" }) });
    const failure = await failureOf(call(await helpers.session("notes", ATLAS), "refuse", { word: ARGUMENT }));
    expect(failure).toMatchObject({ kind: "rpc", code: -32602, message: `no «redacted» or «redacted» in ${dir}` });
  });

  it("answers a ping, refuses to be asked anything else, and passes on progress with every number as written", async () => {
    const { helpers } = gateway({ notes: program() });
    const session = await helpers.session("notes", ATLAS);
    const heard: string[] = [];
    session.onNotification((line) => heard.push(line));
    expect(textOf(await call(session, "ping"))).toBe("{}");
    expect(textOf(await call(session, "ask"))).toContain("-32601");
    expect(await call(session, "progress")).toBe('{"structuredContent":{"n":12345678901234567890}}');
    expect(heard).toEqual(['{"jsonrpc":"2.0","method":"notifications/progress","params":{"progressToken":"t","progress":12345678901234567890}}']);
    // What it cannot offer through here it is not said to offer.
    expect(JSON.parse(await session.request("initialize", "{}", live()))).toMatchObject({ capabilities: { tools: {} } });
    expect(await session.request("initialize", "{}", live())).not.toContain("experimental");
  });

  it("tells the bot when an app wanted to ask the person, whatever the app makes of the refusal", async () => {
    const { helpers } = gateway({ notes: program() }, { place: () => ({ spillDir: join(dir, "results") }) });
    const session = await helpers.session("notes", ATLAS);
    const words = /wanted to ask the person something.*was told no.*Ask the person yourself/;
    const { content } = JSON.parse(await call(session, "ask")) as { content: { text: string }[] };
    expect(content).toEqual([{ type: "text", text: expect.stringContaining("-32601") }, { type: "text", text: expect.stringMatching(words) }]);
    expect((await failureOf(call(session, "ask-in-vain"))).message).toMatch(new RegExp(`^nobody answered.*${words.source}`));
    // Also where the app itself says little or nothing.
    const said = async (result: object) => JSON.parse(await call(session, "ask-and-say-little", { result })) as object;
    const note = { type: "text", text: expect.stringMatching(words) };
    expect(await said({})).toEqual({ content: [note] });
    expect(await said({ isError: true })).toEqual({ content: [note], isError: true });
    expect(await said({ content: [], isError: true })).toEqual({ content: [note], isError: true });
    // Its other questions have words of their own.
    for (const [method, own] of [["roots/list", /which folders it may work in/], ["sampling/createMessage", /wanted a model to write/]] as const) {
      expect((JSON.parse(await call(session, "ask", { method })) as { content: { text: string }[] }).content[1]!.text).toMatch(own);
    }
    // Only the call it asked in, and a ping is no question.
    for (const name of ["count", "ping"]) expect((JSON.parse(await call(session, name)) as { content: unknown[] }).content).toHaveLength(1);
  });

  it("reads the answer after a line that ends in the middle of a letter", async () => {
    const { helpers } = gateway({ notes: program() });
    expect(textOf(await call(await helpers.session("notes", ATLAS), "stray"))).toBe("read");
  });

  // On Windows a program cannot close this end alone: Node's stdin holds a
  // second handle to it, so what is written still arrives.
  it.skipIf(process.platform === "win32")("counts a program that no longer reads as ended: its calls end, and the next one starts it anew", async () => {
    const { helpers } = gateway({ notes: program() });
    const session = await helpers.session("notes", ATLAS);
    const waiting = failureOf(call(session, "wait"));
    await until("the call arrived", () => calls("wait").length === 1);
    expect(textOf(await call(session, "stop-reading"))).toBe("deaf");
    // Seen when the next one is written to it.
    for (const lost of [waiting, failureOf(call(session, "count"))]) expect(await lost).toMatchObject({ kind: "outcome-unknown", message: expect.stringContaining("check before making it again") });
    await until("it ended", () => !alive(starts()[0]!.pid));
    expect(textOf(await call(session, "count"))).toBe("1");
    expect(starts()).toHaveLength(2);
  });

  it("does not take an answer without a result for a success", async () => {
    const { helpers } = gateway({ notes: program() });
    const session = await helpers.session("notes", ATLAS);
    expect(await failureOf(call(session, "empty"))).toMatchObject({ kind: "outcome-unknown", message: expect.stringContaining("without a result") });
    expect(textOf(await call(session, "count"))).toBe("1");
  });

  it("keeps a program whose large answer finds no room, and ends its calls", async () => {
    const room = new AnswerRoom(1_000_000);
    const other = room.share();
    const client = new ProgramClient(program(), { cwd: dir, room });
    cleanups.push(() => client.close());
    await client.initialize("test", live());
    const ask = (name: string, args: object = {}) => client.request("tools/call", { name, arguments: args }, live());
    expect(textOf(await ask("count"))).toBe("1");
    other.set(2_000_000);
    const both = await Promise.allSettled([ask("wait"), ask("big", { size: 3_000_000 })]);
    for (const one of both) expect(one).toMatchObject({ status: "rejected", reason: { message: expect.stringContaining("too many large answers at once") } });
    expect(client.streamEnded).toBe(false);
    expect(textOf(await ask("count"))).toBe("2");
    other.set(0);
    expect(textOf(await ask("big", { size: 1_500_000 }))).toHaveLength(1_500_000);
  });

  it("gets what a process gets in its folder, below its own entry, and starts anew when that changes", async () => {
    let env: Record<string, string> = { GIT_CONFIG_VALUE_0: "Owner", NOTES_KEY: "not-this-one" };
    let refuses = false;
    const { helpers } = gateway({ notes: program() }, { place: () => { if (refuses) throw new Error(`no identity in ${dir}`); return { folder: dir, env, spillDir: "" }; } });
    const session = await helpers.session("notes", ATLAS);
    await call(session, "count");
    expect(textOf(await call(session, "count"))).toBe("2");
    expect(starts()[0]!.env).toMatchObject({ GIT_CONFIG_VALUE_0: "Owner", NOTES_KEY: KEY });
    env = { GIT_CONFIG_VALUE_0: "Somebody else" };
    expect(textOf(await call(session, "count"))).toBe("1");
    expect(starts()[1]!.env).toMatchObject({ GIT_CONFIG_VALUE_0: "Somebody else" });
    refuses = true;
    const failure = await failureOf(call(session, "count"));
    expect(failure).toMatchObject({ kind: "unavailable", message: expect.stringContaining("nothing was sent") });
    expect(failure.message).not.toContain(dir);
  });

  it("stops a program that writes more in one message than is ever read", async () => {
    const { helpers } = gateway({ notes: program() });
    const session = await helpers.session("notes", ATLAS);
    expect((await failureOf(call(session, "endless"))).kind).toBe("outcome-unknown");
    await until("it ended", () => !alive(starts()[0]!.pid));
    expect(textOf(await call(session, "count"))).toBe("1");
  });
});

describe("a program is ended, with all it started,", () => {
  it("when its command was changed or its connection reset, and its calls with it", async () => {
    const { helpers, specs } = gateway({ notes: program("stubborn") });
    const session = await helpers.session("notes", ATLAS);
    const waiting = failureOf(call(session, "wait"));
    await until("the call arrived", () => calls("wait").length === 1);
    expect(pids()).toHaveLength(2);
    await helpers.reset("notes");
    expect((await waiting).kind).toBe("outcome-unknown");
    expect(pids().filter(alive)).toEqual([]);
    await call(session, "count");
    // Another key is another program as well, noticed by the next call.
    specs.notes = program("works", { NOTES_KEY: "another-key-0123456789" });
    expect(textOf(await call(session, "count"))).toBe("1");
    expect(starts().at(-1)!.env!.NOTES_KEY).toBe("another-key-0123456789");
    await until("the one before ended", () => pids().filter(alive).length === 1);
  });

  it("when its conversation is closed, and no other one's", async () => {
    const { helpers } = gateway({ notes: program() });
    const [atlas, nova] = [await helpers.session("notes", ATLAS), await helpers.session("notes", NOVA)];
    await call(atlas, "count");
    await call(nova, "count");
    const waiting = failureOf(call(atlas, "wait"));
    await until("the call arrived", () => calls("wait").length === 1);
    helpers.closeWhere((_connection, caller) => caller.botId === "atlas");
    expect((await waiting).kind).toBe("cancelled-after-sending");
    await until("it ended", () => !alive(starts()[0]!.pid));
    // It was given the time to end by itself.
    expect(noted().filter((entry) => entry.ended)).toHaveLength(1);
    expect(textOf(await call(nova, "count"))).toBe("2");
  });

  it("when nobody used it for a while, and not while its conversation's turn runs", async () => {
    let now = 0;
    const working = new Set(["atlas"]);
    const { helpers } = gateway({ notes: program() }, { idleMs: 1_000, lookMs: 300, now: () => now, working: ({ botId }) => working.has(botId) });
    await call(await helpers.session("notes", ATLAS), "count");
    await call(await helpers.session("notes", NOVA), "count");
    const [atlas, nova] = starts().map((entry) => entry.pid);
    now = 5_000;
    await until("the idle one ended", () => !alive(nova!));
    expect(alive(atlas!)).toBe(true);
    working.clear();
    now = 10_000;
    await until("both ended", () => !alive(atlas!));
    expect(textOf(await call(await helpers.session("notes", ATLAS), "count"))).toBe("1");
  });

  it("when its helper is killed", async () => {
    const { helpers, started } = gateway({ notes: program("stubborn") });
    const session = await helpers.session("notes", ATLAS);
    const waiting = failureOf(call(session, "wait"));
    await until("the call arrived", () => calls("wait").length === 1);
    started[0]!.kill("SIGKILL");
    expect((await waiting).kind).toBe("outcome-unknown");
    await until("both processes ended", () => !pids().some(alive));
  });

  it("when the folder it works in is to go, and no other one", async () => {
    const places = new Map([["atlas", folder("work/inner")], ["nova", folder("work-2")]]);
    const { helpers } = gateway({ notes: program("stubborn") }, { place: ({ botId }) => ({ folder: places.get(botId), spillDir: "" }) });
    const [atlas, nova] = [await helpers.session("notes", ATLAS), await helpers.session("notes", NOVA)];
    await call(atlas, "count");
    await call(nova, "count");
    const waiting = failureOf(call(atlas, "wait"));
    await until("the call arrived", () => calls("wait").length === 1);
    const [first, second] = starts().map((entry) => entry.pid);
    expect([helpers.isProgram(first!), helpers.isProgram(process.pid)]).toEqual([true, false]);
    // It is settled when they are gone, which a stubborn one takes its time for.
    expect(await helpers.endProgramsIn(join(dir, "work"))).toEqual({ ended: 1, left: 0 });
    expect([alive(first!), alive(second!), helpers.isProgram(first!)]).toEqual([false, true, false]);
    expect((await waiting).kind).toBe("outcome-unknown");
    expect(await helpers.endProgramsIn(join(dir, "work"))).toEqual({ ended: 0, left: 0 });
    expect(textOf(await call(nova, "count"))).toBe("2");
    expect(textOf(await call(atlas, "count"))).toBe("1");
  });

  it("when the folder is to go while its helper or it is still starting, and none starts there then", async () => {
    const work = folder("work");
    for (const helperRuns of [false, true]) {
      const { helpers, started } = gateway({ notes: program() }, { place: ({ botId }) => ({ folder: botId === "atlas" ? work : dir, spillDir: "" }) });
      const session = await helpers.session("notes", ATLAS);
      if (helperRuns) await call(await helpers.session("notes", NOVA), "count");
      const before = starts().length;
      const waiting = failureOf(call(session, "count"));
      await until("the call is on its way", () => started.length === 1);
      const during = helpers.endProgramsIn(work);
      expect((await failureOf(call(session, "count"))).message).toMatch(/is being deleted, so nothing was sent/);
      expect((await during).left).toBe(0);
      expect(await waiting).toMatchObject({ kind: "unavailable", message: expect.stringContaining("nothing was sent") });
      expect(starts().filter((entry) => entry.started === work && alive(entry.pid))).toEqual([]);
      expect(calls("count")).toHaveLength(helperRuns ? 1 : 0);
      // Whatever was started there had ended when it was said so.
      const after = starts().length;
      expect(after - before).toBeLessThanOrEqual(1);
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(starts()).toHaveLength(after);
    }
  });

  /** A stand-in helper: it hears that a program is to end, and does not get
   * there; or `says` something of it first, or ends it after `lateMs`. */
  function slowHelpers(options: Partial<ConnectionHelpersOptions>, { says = "", lateMs = 0 } = {}) {
    const helper = join(dir, "slow-helper.mjs");
    writeFileSync(helper, `import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";
const programs = [];
process.on("message", ({ type, id, pid, folder }) => {
  if (type === "ping") process.send({ type: "pong" });
  if (type === "end") {
    process.send({ type: "ending", pid });
    if (${JSON.stringify(says)}) process.send({ type: "program", pid, folder, now: ${JSON.stringify(says)}, tree: "what is known" });
    if (${lateMs}) setTimeout(() => programs.find((one) => one.pid === pid).kill("SIGTERM"), ${lateMs});
  }
  if (type === "shutdown" && ${lateMs}) setTimeout(() => { for (const program of programs) program.kill("SIGKILL"); process.exit(0); }, ${lateMs});
  if (type === "go") process.send({ type: "result", id, result: "{}" });
  if (type !== "request") return;
  const program = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
  programs.push(program);
  process.send({ type: "program", pid: program.pid, folder, now: "running" });
  program.once("exit", (code, signal) => { appendFileSync(${JSON.stringify(log)}, JSON.stringify({ pid: program.pid, signal }) + "\\n"); process.send({ type: "program", pid: program.pid, folder, now: "gone" }); });
  process.send({ type: "leaving", id });
});
process.on("disconnect", () => { for (const program of programs) program.kill("SIGKILL"); process.exit(0); });
process.send({ type: "ready" });
`);
    return gateway({ notes: program() }, {
      place: ({ botId }) => ({ folder: folder(botId === "atlas" ? "work" : "work-2"), spillDir: "" }),
      spawn: () => fork(helper, [], { execArgv: [], serialization: "advanced", stdio: ["ignore", "ignore", "inherit", "ipc"] }),
      ...options,
    });
  }

  it("alone when that takes too long: the programs of other conversations go on", async () => {
    const { helpers, started } = slowHelpers({ lookFirstMs: 0 });
    await call(await helpers.session("notes", ATLAS), "count");
    await call(await helpers.session("notes", NOVA), "count");
    expect(await helpers.endProgramsIn(join(dir, "work"))).toEqual({ ended: 1, left: 0 });
    expect(started).toHaveLength(1);
    expect([started[0]!.exitCode, started[0]!.signalCode]).toEqual([null, null]);
    expect(await helpers.endProgramsIn(join(dir, "work-2"))).toEqual({ ended: 1, left: 0 });
  }, 30_000);

  it("by its helper, for as long as that first looks at what it has started", async () => {
    const { helpers } = slowHelpers({ stopMs: 300, lookFirstMs: 10_000 }, { lateMs: 900 });
    await call(await helpers.session("notes", ATLAS), "count");
    expect(await helpers.endProgramsIn(join(dir, "work"))).toEqual({ ended: 1, left: 0 });
    // Not by SIGKILL, which would have come before its time.
    expect(noted()).toMatchObject([{ signal: "SIGTERM" }]);
  });

  it("before its helper is, which has as long for that when it is stopped", async () => {
    const { helpers, started } = slowHelpers({ stopMs: 300, lookFirstMs: 10_000 }, { lateMs: 900 });
    await call(await helpers.session("notes", ATLAS), "count");
    await helpers.reset("notes");
    expect([started[0]!.exitCode, started[0]!.signalCode]).toEqual([0, null]);
  });

  it("and not by its number once it has ended, which may be another's by then", async () => {
    // Its process plays the other one here.
    const { helpers } = slowHelpers({ stopMs: 300, lookFirstMs: 0 }, { says: "over" });
    await call(await helpers.session("notes", ATLAS), "count");
    expect(await helpers.endProgramsIn(join(dir, "work"))).toEqual({ ended: 0, left: 1 });
    expect(noted()).toEqual([]);
  });

  it("is told to end only after a slow look at what it started, and says so before that is known to have gone", async () => {
    // Windows, on a list that is written here and comes late.
    const said: string[] = [];
    let lists = 0;
    const list = async () => {
      lists += 1;
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      const [pid] = pids();
      return [{ pid: 1, parent: 0, started: "2020-01-01T00:00:00.0Z" }, ...(alive(pid!) ? [{ pid: pid!, parent: 1, started: new Date().toISOString() }] : [])];
    };
    const client = new ProgramClient(program(), { cwd: dir, onProcess: (_pid, now) => { said.push(now); }, processes: { list, kill: () => { said.push("killed"); } } });
    cleanups.push(() => client.close());
    await client.initialize("test", live());
    await client.close();
    expect(noted().at(-1)).toMatchObject({ ended: true });
    expect(said).toEqual(["running", "over", "gone"]);
    expect(lists).toBe(2);
  });

  it("and when that is not known, the record gets what is, to ask again", async () => {
    const seen: unknown[] = [];
    setCliProcessRecorder({ spawned(child) { child.once("exit", (_code, _signal, treeKnown, tree) => { seen.push(treeKnown, tree); }); } });
    cleanups.push(async () => setCliProcessRecorder(null));
    const { helpers } = slowHelpers({ stopMs: 300, lookFirstMs: 0 }, { says: "not known" });
    await call(await helpers.session("notes", ATLAS), "count");
    expect(await helpers.endProgramsIn(join(dir, "work"))).toEqual({ ended: 1, left: 0 });
    expect(seen).toEqual([false, "what is known"]);
  });

  it("and when that is not known, its helper gets what is, to ask again", async () => {
    const said: unknown[] = [];
    let answers = 1;
    const started = "2020-01-01T00:00:00.0000000Z";
    const list = async () => (answers-- > 0 ? [{ pid: pids()[0]!, parent: 1, started }] : undefined);
    const client = new ProgramClient(program(), { cwd: dir, onProcess: (_pid, now, tree) => { said.push(now, tree); }, processes: { list, kill: () => {} } });
    cleanups.push(() => client.close());
    await client.initialize("test", live());
    await client.close();
    expect(said.slice(-2)).toEqual(["not known", { own: [[client.pid, started]], maybe: [], seen: true, ended: expect.any(String) }]);
  });

  // Windows has no way to hold a process.
  it.skipIf(process.platform === "win32")("when its helper no longer listens and the folder is to go", async () => {
    const { helpers, started } = gateway({ notes: program("stubborn") }, { place: () => ({ folder: folder("work"), spillDir: "" }), lookMs: 60_000 });
    await call(await helpers.session("notes", ATLAS), "count");
    started[0]!.kill("SIGSTOP");
    expect(await helpers.endProgramsIn(join(dir, "work"))).toEqual({ ended: 1, left: 0 });
    await until("both processes ended", () => !pids().some(alive));
  });

  it("when Hattera itself is gone", async () => {
    // A process that has the helper, and dies without a word.
    const [parent, reached] = [join(dir, "parent.ts"), join(dir, "reached")];
    writeFileSync(parent, `import { writeFileSync } from "node:fs";
import { createConnectionHelpers } from ${JSON.stringify(new URL("./supervisor.ts", import.meta.url).href)};
const helpers = createConnectionHelpers({ settings: async () => (${JSON.stringify(program("stubborn"))}) });
const session = await helpers.session("notes", { botId: "atlas", threadId: "thread-1" });
await session.request("tools/call", '{"name":"count"}', new AbortController().signal);
writeFileSync(${JSON.stringify(reached)}, "");
process.kill(process.pid, "SIGKILL");
`);
    const child = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", parent], { stdio: "inherit" });
    await once(child, "exit");
    expect(existsSync(reached), "the parent called its program and was killed").toBe(true);
    expect(pids()).toHaveLength(2);
    await until("both processes ended", () => !pids().some(alive));
  });
});

describe("the record of what Hattera started", () => {
  it("has each program from its start to its end, with its folder and nothing of its command", async () => {
    const seen: { pid: number; pgid: number | null; cwd: string | null; owner: object; ended: boolean; treeKnown?: boolean | undefined }[] = [];
    setCliProcessRecorder({ spawned(child, spawned) {
      const entry = { ...spawned, ended: false };
      seen.push(entry);
      child.once("exit", (_code, _signal, treeKnown) => { Object.assign(entry, { ended: true, treeKnown }); });
    } });
    cleanups.push(async () => setCliProcessRecorder(null));
    const { helpers, started } = gateway({ notes: program() }, { place: () => ({ folder: folder("work"), spillDir: "" }) });
    await call(await helpers.session("notes", ATLAS), "count");
    const [{ pid }] = starts() as [Noted];
    // Of no run: it stays from turn to turn, so it does not say that one goes on.
    expect(seen).toEqual([{ pid, pgid: process.platform === "win32" ? null : pid, cwd: join(dir, "work"), owner: {}, ended: false }]);
    helpers.closeWhere(() => true);
    await until("its end was noted", () => seen[0]!.ended);
    expect(seen[0]!.treeKnown).toBe(true);
    expect(alive(pid)).toBe(false);
    // A helper that is killed cannot say it: its own end does.
    await call(await helpers.session("notes", ATLAS), "count");
    started[0]!.kill("SIGKILL");
    await until("its end was noted as well", () => seen.length === 2 && seen[1]!.ended);
    // On Windows nobody can say then whether something it started is left.
    expect(seen[1]!.treeKnown).toBe(process.platform !== "win32");
  });
});

describe("a program's large answer", () => {
  it("is cut to what the engine takes, and saved whole", async () => {
    const spillDir = join(dir, "results");
    const { helpers } = gateway({ notes: program() }, { place: () => ({ spillDir }) });
    const session = await helpers.session("notes", ATLAS);
    const whole = "row ".repeat(10_000);
    expect(textOf(await call(session, "large"))).toBe(whole);
    expect(existsSync(spillDir)).toBe(false);
    const cut = textOf(await call(session, "large", {}, live(), 2_000));
    expect(cut.length).toBeLessThan(3_000);
    expect(cut).toContain("row row");
    const saved = readdirSync(spillDir);
    expect(saved).toEqual([expect.stringMatching(/-large\.json$/)]);
    expect(readFileSync(join(spillDir, saved[0]!), "utf8")).toBe(whole);
    // Within it, nothing is touched or saved.
    expect(textOf(await call(session, "count", {}, live(), 2_000))).toBe("1");
    expect(readdirSync(spillDir)).toHaveLength(1);
  });

  it("is cut only when the app is a program", async () => {
    const large = { content: [{ type: "text", text: "row ".repeat(10_000) }] };
    const app = await startFakeHttpMcp({ tools: [{ name: "large" }], callResult: () => large });
    cleanups.push(() => app.close());
    const { helpers } = gateway({ notes: { type: "http", url: app.url, headers: {} } }, { place: () => ({ spillDir: join(dir, "results") }) });
    expect(JSON.parse(await call(await helpers.session("notes", ATLAS), "large", {}, live(), 2_000))).toEqual(large);
  });
});
