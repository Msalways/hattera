#!/usr/bin/env node
// Fake of the claude CLI's stream-json surface, for driver tests.
// Reads the prompt from stdin (one stream-json line), then plays a
// scripted session. Failure modes are toggled by env var, mirroring how
// the real thing misbehaves:
//
//   FAKE_CLAUDE_MODE   happy (default) | exit-early | hang | malformed |
//                      dead-session (fails only when --resume is passed)
//                      | stale-session (a --resume launch answers each
//                        message with the error result 2.1.295 gives a
//                        session it no longer has, with no init, and stays
//                        up until stdin ends) | error-result (every launch
//                        answers that way, resumed or not)
//                      | resume-dies-after-init (a --resume launch emits
//                        init, then exits without result or output)
//                      | stream (partial-message text deltas before the
//                        whole-message frame, plus subagent noise to drop)
//                      | not-logged-in (the frames a signed-out CLI really
//                        sends, captured from 2.1.263)
//                      | api-error (the CLI reports a non-auth API error as
//                        assistant text, then an error result; no model output)
//                      | usage-limit (the account's usage limit refused the
//                        call: the api-error frame and result 2.1.295 sends,
//                        code usage_limit_reached, carrying the refused window)
//   FAKE_CLAUDE_API_ERROR text for the api-error frame (default: overloaded;
//                      for usage-limit, the weekly limit's words).
//   FAKE_CLAUDE_RATE_LIMIT JSON rate_limit_info: each turn reports it in a
//                      `rate_limit_event` after init, as the CLI does from the
//                      API's headers ({status, rateLimitType, resetsAt, …}).
//   FAKE_CLAUDE_MODE_FILE / FAKE_CLAUDE_RATE_LIMIT_FILE / FAKE_CLAUDE_API_ERROR_FILE
//                      read at each turn when the file exists: its contents
//                      replace FAKE_CLAUDE_MODE (usage-limit, api-error or
//                      happy only), FAKE_CLAUDE_RATE_LIMIT or
//                      FAKE_CLAUDE_API_ERROR for that turn, so a test can
//                      make one account fail and later recover.
//   FAKE_CLAUDE_RELEASE with hang: the turn ends normally once this file exists.
//   FAKE_CLAUDE_DUMP   path to write {argv, env, cwd, prompt, systemPrompt,
//                      mcpConfig} as JSON at each turn this process is given
//                      (the latest turn wins), so the test can assert on argv
//                      shape and env hygiene. mcpConfig and systemPrompt are
//                      read once, at the first turn, the way the real CLI
//                      reads its launch files — the driver writes them to a
//                      private temp dir and deletes it when that turn
//                      settles, so a test cannot open them after the fact.
//                      A process kept warm for later turns still has them.
//   FAKE_CLAUDE_EXIT_AFTER_TURN 1: the process exits once its turn is
//                      answered, like a CLI that ended between turns, so
//                      every later turn launches again (with --resume).
//   FAKE_CLAUDE_GONE_AFTER_TURN path: once its turn is answered, the process
//                      stops reading stdin, so a write to it fails (POSIX;
//                      on Windows Node's stdin holds a duplicate handle, so
//                      the write can still land), writes <path>.closed, and
//                      exits once <path> exists — a CLI that ended between
//                      turns before the driver saw it go.
//   FAKE_CLAUDE_TEXT_FILE path whose contents are the one-shot text mode's
//                      reply, read fresh each run so a suite sharing one
//                      server can vary it per test. A missing file, or a body
//                      of exactly __FAIL__, makes the call fail outright —
//                      the shape a caller's fallback path has to survive.
//   FAKE_CLAUDE_TEXT_ROUTES path of a JSON object {"marker": "reply"}, read
//                      fresh each run: a one-shot prompt containing a marker
//                      gets that reply (first match wins), before
//                      FAKE_CLAUDE_TEXT_FILE is consulted.
//   FAKE_CLAUDE_TEXT_DUMP like FAKE_CLAUDE_DUMP, but for one-shot text runs,
//                      so they never overwrite a turn's dump mid-test.
//   FAKE_CLAUDE_TEXT_HANG when set, the one-shot text mode never replies —
//                      the caller's abort signal is the only way it ends,
//                      which is exactly what its tests need to prove.
//   FAKE_CLAUDE_TEXT_RESULT raw --output-format json one-shot response;
//                      unset, wraps the text reply with synthetic usage.
//   FAKE_CLAUDE_REPLIES JSON array of strings (or string arrays for multiple
//                      assistant items) used in order across turns. This makes
//                      bounded multi-turn orchestration deterministic.
//   FAKE_CLAUDE_REPLY_STATE Optional counter file shared by fresh CLI
//                      processes so scripted replies keep their order.
//   FAKE_CLAUDE_TOOL_CALLS JSON array of {name, input?, ok?, hold?}, {text}, {think} or {waitMs}
//                      ({think}: reasoning text streamed; {waitMs}: pause the script;
//                      {text}: assistant words at that position; hold: the call never
//                      reports a result and the turn stays open): the tool calls
//                      each turn makes, in order and before its reply text —
//                      one tool_use (fresh id, that name and input) followed
//                      by its tool_result (is_error unless ok, default true).
//                      Unset, a turn makes the single default Bash call.
//   FAKE_CLAUDE_USES_CLOUD_COMPUTER 1: a turn launched with the cloud
//                      computer's tools (the harness-mcp-proxy `computer`
//                      server in --mcp-config) first takes one screenshot
//                      through them, over stdio, the way a model's first
//                      computer call does; the call and its result are
//                      reported like any tool call before the reply.
//   FAKE_CLAUDE_HOOKS  1: honour the `hooks` block of the --settings file the
//                      way the real CLI does — after each tool_result run
//                      every PostToolUse command with the event JSON on
//                      stdin (synchronously, inheriting this env), and once
//                      at the end run the Stop commands. A PostToolUse
//                      command that prints {"continue": false} ends the turn
//                      there, as the real CLI (2.1.358) does: a success, no
//                      closing words and no Stop hook.
//   FAKE_CLAUDE_HANDS_IN JSON arguments of submit_result: a delegated run's
//                      turn first hands that result in itself, through the
//                      agents server it was launched with, over stdio.
//   FAKE_CLAUDE_HANDS_OFF path of a file with JSON arguments of delegate: the
//                      next turn of a chat (no delegated run) takes the file
//                      away and makes that hand-off itself, the same way.
//   FAKE_CLAUDE_COMPACT 1: on this process's second and later turns, play a
//                      compaction the way the CLI does — run the PreCompact
//                      hooks (trigger auto), then the SessionStart hooks with
//                      source "compact", and treat whatever SessionStart's
//                      stdout said as context by echoing it into the reply.
//   FAKE_CLAUDE_TURN_STATE path of a counter file shared by fresh CLI
//                      processes, so FAKE_CLAUDE_COMPACT's "second turn"
//                      survives a respawn between turns.
//   FAKE_CLAUDE_CONTEXT_TOKENS report this latest-prompt size in a scripted
//                      room-plan reply, for automatic compaction fixtures.
//   FAKE_CLAUDE_AUTH   in (default) | out | unsupported | malformed |
//                      inherited-api-key — what `auth status` reports
//   FAKE_CLAUDE_AUTH_FILE path whose contents (in | out), when it exists,
//                      replace FAKE_CLAUDE_AUTH, read by each process as it
//                      starts: an account that signs out while Hattera runs.
//                      A turn started while it says out answers as
//                      not-logged-in does.
//   FAKE_CLAUDE_REFUSED_MODELS_FILE path, read at each turn when it exists:
//                      comma-separated --model values the account's key does
//                      not cover. A turn on one is refused the way the CLI
//                      relays an API key refusal (an authentication_failed
//                      frame, then an error result), while the account stays
//                      signed in and its other models run. Emptying the file
//                      is the owner fixing the key.
//   FAKE_CLAUDE_AUTO_UNAVAILABLE_MODELS comma-separated --model values for
//                      which `--permission-mode auto` starts in "default",
//                      the way the real CLI (2.1.266) does for Haiku 4.5 and
//                      Sonnet 4.5: init reports the mode it actually runs in.
//   FAKE_CLAUDE_LATE_STEER_GATE path: a message that arrives mid-turn landed
//                      after the turn's last model call began. The real CLI
//                      (2.1.282) cannot fold it then: it finishes the turn
//                      with `result` and runs the message as its NEXT turn on
//                      the same stdin — init, tool call, reply. In `slow`
//                      mode that reply waits for this file, so a test can
//                      probe the harness while the continuation is running.
//   FAKE_CLAUDE_LATE_STEER_INIT_GATE path: with the gate above, the late
//                      turn's `init` waits for this file too, so a test can
//                      act while the first result is held and nothing has
//                      announced the continuation yet.
//   FAKE_CLAUDE_LATE_STEER_SILENT 1: the late turn prints `init` and then
//                      nothing at all — a continuation that never speaks.
//   FAKE_CLAUDE_SLOW_FINISH_GATE path: `slow` replies once this file exists;
//                      a body of exactly "fail" then ends the turn as an
//                      engine error (is_error) instead of a success.
//   FAKE_CLAUDE_SLOW_TAIL_TOOL 1: `slow` makes one more tool call right
//                      before its reply — a fold seam the harness sees after
//                      a steer that was already too late to be folded.
//   FAKE_CLAUDE_QUEUED_TURN_COUNT unset | zero | count — whether a result
//                      carries queued_turn_count. Unset: absent, an older
//                      CLI. zero: always 0, what 2.1.282 reports for words
//                      waiting on stdin (they are not in its command queue,
//                      yet it runs them next). count: the late steers still
//                      queued, the field's documented meaning.
//   Every result's total_cost_usd is the process's running total (0.01 per
//   result), the way the real CLI reports it: read the latest, never sum.
//   Its modelUsage is the same running count per model (tokens and costUSD).
//   FAKE_CLAUDE_COST_STATE dir: the real CLI (2.1.282) restores a session's
//                      running cost on --resume, so a resumed process's first
//                      total already counts the earlier turns. The fake saves
//                      its running cost per session id here, and a --resume
//                      launch starts from it.
//   FAKE_CLAUDE_ROUTER_PING 1: before each turn's reply, send one POST to
//                      $ANTHROPIC_BASE_URL/v1/messages carrying the headers
//                      the real CLI derives from its env (ANTHROPIC_AUTH_TOKEN
//                      as a Bearer token, ANTHROPIC_API_KEY as x-api-key), so a
//                      test's stub router sees what a real turn would send.
//                      Nothing is sent when ANTHROPIC_BASE_URL is unset.
//   FAKE_CLAUDE_RESUMED_API_ERROR 1: a --resume launch plays its first turn
//                      the `api-error` way — an error result with no cost
//                      figure — and its later turns normally.
//   FAKE_CLAUDE_EXIT_DELAY_MS ms this process keeps running after SIGTERM
//                      before it exits: a CLI that is slow to stop, as one
//                      can be on Windows, where taskkill is asynchronous.
//   FAKE_CLAUDE_MODELS JSON array of {value, displayName, description}: the
//                      models an `initialize` control request lists, the
//                      answer the real CLI's control channel gives (what its
//                      /model picker offers: aliases such as `default`, full
//                      and dated ids, and bracketed forms, mixed), beside
//                      made-up account, commands and session fields. FAKE_CLAUDE_MODELS_FILE: the
//                      same, read at each request when the file exists.
//                      Neither set: `initialize` is refused like any control
//                      request the fake does not know (an older CLI).
//   FAKE_CLAUDE_LIST_LOG path: each `initialize` that lists models appends
//                      one line, so a test can count the listings.
//   FAKE_CLAUDE_PROBE_LOG path: each snapshot probe appends one line,
//                      `<version|help|auth> <pid>`, as it starts, so a test
//                      can count the probes and find one it is holding.
//   FAKE_CLAUDE_HOLD_VERSION / _HELP / _AUTH path: that snapshot probe
//                      (`--version`, `--help`, `auth status`) answers only
//                      once <path> exists — a CLI that is slow to answer
//                      (the real `auth status` can take a second).
//
// Keep this file dependency-free — it runs as a bare `node` subprocess.
import { spawnSync } from "node:child_process";
import { connect } from "node:net";
import { appendFileSync, closeSync, existsSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runRoomHandoffAgent } from "./room-handoff-agent.ts";

const authFromFile = process.env.FAKE_CLAUDE_AUTH_FILE && existsSync(process.env.FAKE_CLAUDE_AUTH_FILE)
  ? readFileSync(process.env.FAKE_CLAUDE_AUTH_FILE, "utf8").trim()
  : undefined;
const mode = authFromFile === "out" ? "not-logged-in" : process.env.FAKE_CLAUDE_MODE ?? "happy";
/** A file's trimmed contents, or undefined when it is unset or missing. */
const fileSwitch = (path: string | undefined): string | undefined => (path && existsSync(path) ? readFileSync(path, "utf8").trim() : undefined);
/** The mode of the turn starting now: the mode file's, when it names one. */
const turnMode = (): string => {
  const switched = fileSwitch(process.env.FAKE_CLAUDE_MODE_FILE);
  return switched === "usage-limit" || switched === "api-error" || switched === "happy" ? switched : mode;
};

// Concurrent bot/room turns share a capture path. Publish whole JSON in one
// rename so neither another writer nor a test reader can see a partial dump.
// Kept local like the Codex fake: subprocess fixtures cannot import ../atomic.
const writeDumpAtomic = (path: string, contents: string): void => {
  const tmp = `${path}.${process.pid}.tmp`;
  const delays = [5, 10, 20, 40, 80];
  try {
    writeFileSync(tmp, contents);
    for (let attempt = 0; ; attempt += 1) {
      try {
        renameSync(tmp, path);
        return;
      } catch (error) {
        // Windows indexers can briefly hold either file open.
        const code = (error as NodeJS.ErrnoException).code ?? "";
        if (!["EPERM", "EACCES", "EBUSY"].includes(code) || attempt >= delays.length) throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delays[attempt]);
      }
    }
  } finally {
    try { unlinkSync(tmp); } catch { /* already renamed, or failed cleanup */ }
  }
};

// Follow the spawning server down, including on Windows where ppid does
// not change after parent exit. Inline: fakes must stay self-contained.
{
  const spawner = process.ppid;
  const orphanWatch = setInterval(() => {
    if (process.ppid !== spawner) process.exit(0);
    try { process.kill(spawner, 0); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") process.exit(0);
    }
  }, 500);
  orphanWatch.unref();
}
{
  const exitDelay = Number(process.env.FAKE_CLAUDE_EXIT_DELAY_MS);
  if (Number.isFinite(exitDelay) && exitDelay > 0) {
    process.on("SIGTERM", () => { setTimeout(() => process.exit(0), exitDelay); });
  }
}
const scriptedReplies = (() => {
  try {
    const parsed = JSON.parse(process.env.FAKE_CLAUDE_REPLIES ?? "[]");
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((value): value is string | string[] =>
      typeof value === "string" || (Array.isArray(value) && value.every((part) => typeof part === "string"))
    );
  } catch {
    return [];
  }
})();
type ScriptedToolCall = { name: string; id?: string; input: Record<string, unknown>; ok: boolean; output?: unknown; text?: string; think?: string; waitMs?: number; hold?: boolean };
// null = unset (or unparseable): keep the single default Bash call.
const scriptedToolCalls: ScriptedToolCall[] | null = (() => {
  const raw = process.env.FAKE_CLAUDE_TOOL_CALLS;
  if (raw === undefined) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    return parsed
      .filter((call): call is { name?: unknown; text?: unknown; think?: unknown; waitMs?: unknown; hold?: unknown; id?: unknown; input?: unknown; ok?: unknown; output?: unknown } => typeof call?.name === "string" || typeof call?.text === "string" || typeof call?.think === "string" || typeof call?.waitMs === "number")
      .map((call) => ({
        name: typeof call.name === "string" ? call.name : "",
        ...(typeof call.text === "string" ? { text: call.text } : {}),
        ...(typeof call.think === "string" ? { think: call.think } : {}),
        ...(typeof call.waitMs === "number" ? { waitMs: call.waitMs } : {}),
        ...(call.hold === true ? { hold: true } : {}),
        ...(typeof call.id === "string" ? { id: call.id } : {}),
        input: call.input && typeof call.input === "object" && !Array.isArray(call.input) ? call.input as Record<string, unknown> : {},
        ok: call.ok !== false,
        output: call.output,
      }));
  } catch {
    return null;
  }
})();
let toolUseCount = 0;
let scriptedReplyIndex = 0;
const nextScriptedReply = (): string[] => {
  const stateFile = process.env.FAKE_CLAUDE_REPLY_STATE;
  let index = scriptedReplyIndex;
  if (stateFile) {
    try {
      index = Number(readFileSync(stateFile, "utf8")) || 0;
    } catch {}
    writeFileSync(stateFile, String(index + 1));
  } else {
    scriptedReplyIndex += 1;
  }
  const reply = scriptedReplies[index] ?? "hello from fake claude";
  return Array.isArray(reply) ? reply : [reply];
};

const argv = process.argv.slice(2);
const settingsHooks: Record<string, Array<{ hooks?: Array<{ type?: string; command?: string; args?: string[]; timeout?: number }> }>> = (() => {
  if (process.env.FAKE_CLAUDE_HOOKS !== "1") return {};
  const i = argv.indexOf("--settings");
  if (i === -1) return {};
  try {
    const parsed = JSON.parse(readFileSync(argv[i + 1]!, "utf8"));
    return parsed && typeof parsed.hooks === "object" ? parsed.hooks : {};
  } catch {
    return {};
  }
})();
/** Run every command hook registered for `event`, like the real CLI: JSON on
 * stdin, wait for exit (bounded). A hook with `args` is started as a program,
 * any other as a shell line. */
function runHooks(event: string, payload: Record<string, unknown>): string {
  let stdout = "";
  for (const entry of settingsHooks[event] ?? []) {
    for (const hook of entry.hooks ?? []) {
      if (hook.type !== "command" || !hook.command) continue;
      const result = spawnSync(hook.command, hook.args ?? [], {
        shell: !hook.args,
        input: JSON.stringify({ hook_event_name: event, session_id: "fake-session", cwd: process.cwd(), ...payload }),
        env: process.env,
        timeout: ((hook.timeout ?? 5) + 1) * 1000,
        stdio: ["pipe", "pipe", "pipe"],
        encoding: "utf8",
      });
      stdout += result.stdout ?? "";
    }
  }
  return stdout;
}
/** What the hooks of one tool call printed ends the turn. */
const endsTurn = (printed: string): boolean => {
  try { return JSON.parse(printed).continue === false; } catch { return false; }
};
let turnsPlayed = 0;
let resumedErrorPlayed = false;
const argAfter = (flag: string): string | null => {
  const i = argv.indexOf(flag);
  return i === -1 ? null : (argv[i + 1] ?? null);
};

const out = (obj: unknown) => {
  // Verification can model a partial provider result without changing the live app.
  if (process.env.FAKE_CLAUDE_TURN_USAGE && obj && typeof obj === "object" && "type" in obj && obj.type === "result") {
    obj = { ...obj, usage: JSON.parse(process.env.FAKE_CLAUDE_TURN_USAGE) };
  }
  return process.stdout.write(JSON.stringify(obj) + "\n");
};

// Snapshot probes: each answers on argv alone and exits without reading stdin.
const probe = argv[0] === "--version" ? "version" : argv[0] === "--help" ? "help" : argv[0] === "auth" && argv[1] === "status" ? "auth" : null;
if (probe) {
  if (process.env.FAKE_CLAUDE_PROBE_LOG) appendFileSync(process.env.FAKE_CLAUDE_PROBE_LOG, `${probe} ${process.pid}\n`);
  const hold = process.env[`FAKE_CLAUDE_HOLD_${probe.toUpperCase()}`];
  while (hold && !existsSync(hold)) await new Promise((resolve) => setTimeout(resolve, 20));
}

if (argv[0] === "--version") {
  // FAKE_CLAUDE_VERSION lets a test stand in for an older CLI: the driver
  // withholds flags that version predates (CLAUDE_FLAG_FLOORS).
  process.stdout.write(`${process.env.FAKE_CLAUDE_VERSION ?? "2.1.232"} (Claude Code)\n`);
  process.exit(0);
}

if (argv[0] === "--help") {
  // Lists --autocompact in the option column like the real CLI, unless the
  // fake stands in for a build without it: FAKE_CLAUDE_AUTOCOMPACT=0, or a
  // version below the 2.1.122 floor.
  const [maj = 0, min = 0, pat = 0] = (process.env.FAKE_CLAUDE_VERSION ?? "2.1.232").split(".").map(Number);
  const has = process.env.FAKE_CLAUDE_AUTOCOMPACT !== "0" && (maj > 2 || (maj === 2 && (min > 1 || (min === 1 && pat >= 122))));
  // The flags a one-shot call trims itself with, unless the fake stands in
  // for a CLI without them: FAKE_CLAUDE_ONE_SHOT_FLAGS=0.
  const oneShot = process.env.FAKE_CLAUDE_ONE_SHOT_FLAGS === "0" ? ""
    : "  --effort <level>  Effort level for the current session (low, medium, high, xhigh, max)\n  --system-prompt <prompt>  System prompt to use for the session\n  --disable-slash-commands  Disable all skills\n"
      + "  --settings <file-or-json>  Path to a settings JSON file or a JSON string to load additional settings from\n";
  process.stdout.write(
    `Usage: claude [options]\n\nOptions:\n  --model <model>  Model\n${oneShot}${has ? "  --autocompact <tokens>  Compaction window\n" : ""}  -h, --help  Display help\n`,
  );
  process.exit(0);
}

if (argv[0] === "update") {
  if (process.env.FAKE_CLAUDE_UPDATE === "fail") {
    process.stderr.write("fake-claude: simulated update failure\n");
    process.exit(1);
  }
  process.stdout.write("Claude Code is up to date.\n");
  process.exit(0);
}

if (argv[0] === "auth" && argv[1] === "status") {
  const auth = authFromFile ?? process.env.FAKE_CLAUDE_AUTH ?? "in";
  if (auth === "unsupported") {
    process.stderr.write("error: unknown command 'auth'\n");
    process.exit(1);
  }
  if (auth === "malformed") {
    process.stdout.write("not json\n");
    process.exit(0);
  }
  const loggedIn = auth === "in" || (auth === "inherited-api-key" && Boolean(process.env.ANTHROPIC_API_KEY));
  process.stdout.write(
    JSON.stringify({ loggedIn, authMethod: loggedIn ? "claude.ai" : "none", apiProvider: "firstParty" }) + "\n",
    () => process.exit(auth === "out" ? 1 : 0),
  );
}

// One-shot helper mode used by generateText/reviewPermission. The prompt is
// deliberately read from stdin so sensitive review text never appears in
// argv or process listings.
if (["text", "json"].includes(argAfter("--output-format") ?? "")) {
  const prompt = await new Promise<string>((resolve) => {
    let input = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => { input += chunk; });
    process.stdin.on("end", () => resolve(input));
  });
  // Memory upkeep's background one-shots (on for every bot) never overwrite
  // the shared turn dump a test reads; FAKE_CLAUDE_TEXT_DUMP still records them.
  const upkeepCall = /You are the (?:CAPTURE|TIDY|ORGANIZE) step of a memory system/.test(prompt);
  const oneShotDump = process.env.FAKE_CLAUDE_TEXT_DUMP ?? (upkeepCall ? undefined : process.env.FAKE_CLAUDE_DUMP);
  if (oneShotDump) {
    writeDumpAtomic(
      oneShotDump,
      JSON.stringify({ pid: process.pid, argv, env: process.env, prompt, mcpConfig: null, cwd: process.cwd() }, null, 2),
    );
  }
  if (process.env.FAKE_CLAUDE_TEXT_HANG) {
    // a repeating timer keeps the loop alive without settling the
    // top-level await, which Node would otherwise treat as fatal
    await new Promise(() => setInterval(() => {}, 1 << 30));
  }
  const replyText = (text: string, code = 0) => {
    const model = argAfter("--model") ?? "claude-haiku-4-5";
    process.stdout.write(argAfter("--output-format") === "json"
      ? process.env.FAKE_CLAUDE_TEXT_RESULT ?? JSON.stringify({
          type: "result", is_error: code !== 0, result: text,
          usage: { input_tokens: 10, cache_read_input_tokens: 2, cache_creation_input_tokens: 3, output_tokens: 5 },
          total_cost_usd: 0.01,
          modelUsage: { [model]: { inputTokens: 10, cacheReadInputTokens: 2, cacheCreationInputTokens: 3, outputTokens: 5, costUSD: 0.01 } },
        })
      : code === 0 ? text : "");
    process.exit(code);
  };
  // FAKE_CLAUDE_TEXT_ROUTES: a JSON file {"marker": "reply"}, re-read each
  // run; the first marker the prompt contains picks the reply, so one run
  // can answer a capture, a tidy-up and a title differently.
  if (process.env.FAKE_CLAUDE_TEXT_ROUTES && existsSync(process.env.FAKE_CLAUDE_TEXT_ROUTES)) {
    try {
      const routes = JSON.parse(readFileSync(process.env.FAKE_CLAUDE_TEXT_ROUTES, "utf8")) as Record<string, string>;
      const hit = Object.entries(routes).find(([marker]) => prompt.includes(marker));
      // "__HANG__" never answers, for a caller's own time limit.
      if (hit?.[1] === "__HANG__") await new Promise(() => setInterval(() => {}, 1 << 30));
      if (hit) {
        replyText(hit[1]);
      }
    } catch {
      // a malformed routes file falls through to the plain reply below
    }
  }
  if (process.env.FAKE_CLAUDE_TEXT_FILE) {
    const file = process.env.FAKE_CLAUDE_TEXT_FILE;
    const reply = existsSync(file) ? readFileSync(file, "utf8") : "__FAIL__";
    if (reply.trim() === "__FAIL__") {
      process.stderr.write("fake one-shot text failed\n");
      replyText("fake one-shot text failed", 1);
    }
    replyText(reply);
  }
  replyText("fake generated text\n");
}

// Line-driven, like the real CLI under --input-format stream-json: each user
// message starts a turn; a message that arrives WHILE a turn is playing is
// folded into it (the real CLI delivers it before the next model call — the
// harness calls that a steer); the process stays alive with stdin open and
// exits only when stdin ends. `slow` leaves a gap between the tool result
// and the reply so a test can steer into it.
type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };
const sessionId = argAfter("--resume") ?? argAfter("--session-id") ?? "fake-session";
const model = argAfter("--model") ?? "claude-fake";
// FAKE_CLAUDE_INIT_MODEL: the model init reports, when it differs from the
// one asked for; empty omits it (P1-06 actual-model tests). Unset reports
// the requested model, as the real CLI does.
const initModel = process.env.FAKE_CLAUDE_INIT_MODEL === undefined ? model : process.env.FAKE_CLAUDE_INIT_MODEL;
const initModelField = initModel ? { model: initModel } : {};
// The mode init reports: what was asked for, unless auto is unavailable for
// this model, in which case the real CLI silently runs Manual ("default").
const requestedPermissionMode = argAfter("--permission-mode") ?? "default";
const autoUnavailableFor = (process.env.FAKE_CLAUDE_AUTO_UNAVAILABLE_MODELS ?? "").split(",").filter(Boolean);
let permissionMode =
  requestedPermissionMode === "auto" && autoUnavailableFor.includes(model) ? "default" : requestedPermissionMode;
// The built-in tools init reports, as the real CLI does: --tools when given,
// else its default set. FAKE_CLAUDE_KEEP_BASH=1 plays a CLI that keeps Bash
// whatever it was told.
const toolsFlag = argAfter("--tools");
const tools = [...new Set([...(toolsFlag ? toolsFlag.split(",") : ["Bash", "Read", "Edit", "Write", "Glob", "Grep", "WebFetch", "WebSearch"]),
  ...(process.env.FAKE_CLAUDE_KEEP_BASH === "1" ? ["Bash"] : [])])];
/** The launch files, as the first turn read them (FAKE_CLAUDE_DUMP). */
let launchFiles: Record<string, unknown> | null = null;
let turnRunning = false;
let steered: string[] = [];
/** The folded steers as they were sent, echoed when the reply takes them in. */
let steeredMessages: JsonValue[] = [];
// --replay-user-messages (2.1.282): each stdin user message is echoed, with
// the uuid it was sent with, as a turn takes it in — the prompt as its turn
// starts, a folded steer before the reply that answers it, a late steer as
// its own turn starts.
const replayUserMessages = argv.includes("--replay-user-messages");
let replayCount = 0;
const replay = (sent: JsonValue) => {
  if (!replayUserMessages) return;
  const message = (sent ?? {}) as { uuid?: unknown; message?: unknown };
  const uuid = typeof message.uuid === "string" ? message.uuid : `fake-replay-${process.pid}-${++replayCount}`;
  out({ type: "user", message: message.message ?? null, uuid, session_id: sessionId, parent_tool_use_id: null, isReplay: true });
};
const replaySteered = () => {
  for (const message of steeredMessages.splice(0)) replay(message);
};
// Messages that landed after the running turn's last model call
// (FAKE_CLAUDE_LATE_STEER_GATE): each becomes the next turn once it ends.
const lateSteers: JsonValue[] = [];
let lateContinuation = false;
let lateTurnWaiting = false;
// the running cost behind total_cost_usd and modelUsage; a --resume launch
// starts from the session's saved one (FAKE_CLAUDE_COST_STATE)
type FakeModelUsage = { inputTokens: number; outputTokens: number; cacheReadInputTokens: number; cacheCreationInputTokens: number; costUSD: number };
const costStateFile = process.env.FAKE_CLAUDE_COST_STATE ? join(process.env.FAKE_CLAUDE_COST_STATE, `${sessionId}.json`) : null;
const runningCost: { total: number; modelUsage: Record<string, FakeModelUsage> } = (() => {
  if (costStateFile && argv.includes("--resume")) {
    try {
      return JSON.parse(readFileSync(costStateFile, "utf8"));
    } catch {}
  }
  return { total: 0, modelUsage: {} };
})();
let stdinEnded = false;
let steerGateArmed = false;

// Ownership-race fixture: after accepting the first prompt, stop consuming
// stdin until the test creates this file. A large second write then leaves
// adapter.steer() genuinely pending while the first turn settles and another
// HTTP request deletes or switches the bot.
const armSteerGate = () => {
  const gate = process.env.FAKE_CLAUDE_STEER_GATE;
  if (!gate || steerGateArmed) return;
  steerGateArmed = true;
  process.stdin.pause();
  const poll = setInterval(() => {
    if (!existsSync(gate)) return;
    clearInterval(poll);
    process.stdin.resume();
  }, 10);
};

const promptText = (prompt: JsonValue): string => {
  const m = prompt && typeof prompt === "object" && !Array.isArray(prompt) ? (prompt as { message?: { content?: unknown } }).message : undefined;
  return typeof m?.content === "string" ? m.content : "";
};

/** A message the finished turn could not fold runs as the next turn — once
 * FAKE_CLAUDE_LATE_STEER_INIT_GATE, if set, lets its `init` out. True while
 * one is queued or waiting. */
const startLateTurn = (): boolean => {
  if (lateTurnWaiting) return true;
  const late = lateSteers[0];
  if (late === undefined) return false;
  const initGate = process.env.FAKE_CLAUDE_LATE_STEER_INIT_GATE;
  if (initGate && !existsSync(initGate)) {
    lateTurnWaiting = true;
    const poll = setInterval(() => {
      if (!existsSync(initGate)) return;
      clearInterval(poll);
      lateTurnWaiting = false;
      finishIfDone();
    }, 10);
    return true;
  }
  lateSteers.shift();
  playTurn(late, true);
  return true;
};

const finishIfDone = () => {
  if (turnRunning) return;
  if (startLateTurn()) return;
  if (stdinEnded) process.exit(0);
  if (process.env.FAKE_CLAUDE_EXIT_AFTER_TURN === "1") process.stdout.write("", () => process.exit(0));
  const gone = process.env.FAKE_CLAUDE_GONE_AFTER_TURN;
  if (gone) process.stdout.write("", () => {
    // the read end itself: Node keeps fd 0 open through stdin.destroy()
    process.stdin.pause();
    closeSync(0);
    writeFileSync(`${gone}.closed`, "closed");
    setInterval(() => { if (existsSync(gone)) process.exit(0); }, 10);
  });
};

const finishTurn = () => {
  runHooks("Stop", { stop_hook_active: false });
  out({ type: "result", is_error: false, stop_reason: "end_turn", total_cost_usd: 0.01, usage: { input_tokens: 10, cache_read_input_tokens: 2, output_tokens: 5 } });
  turnRunning = false;
  finishIfDone();
};

/** The --mcp-config, --append-system-prompt-file and --settings files, read
 * the way the real CLI reads them: once, at launch. */
const readLaunchFiles = (): Record<string, unknown> => {
  const configPath = argAfter("--mcp-config");
  let mcpConfig: unknown = null;
  if (configPath) {
    try {
      mcpConfig = JSON.parse(readFileSync(configPath, "utf8"));
    } catch {
      /* leave null — the test will see it */
    }
  }
  const systemPromptPath = argAfter("--append-system-prompt-file");
  const settingsPath = argAfter("--settings");
  const settings = settingsPath ? JSON.parse(readFileSync(settingsPath, "utf8")) : null;
  const settingsMode = settingsPath ? statSync(settingsPath).mode & 0o777 : null;
  let systemPrompt: string | null = null;
  if (systemPromptPath) {
    try {
      systemPrompt = readFileSync(systemPromptPath, "utf8");
    } catch {
      /* leave null — the test will see it */
    }
  }
  return { systemPrompt, mcpConfig, settings, settingsMode };
};

/** One screenshot through the launched cloud computer server, if this turn
 * has one: the server answers once the harness has created or woken the
 * computer (or refused to). Synchronous, like the turn loop around it. */
const useCloudComputer = () => {
  const server = launchedServer("computer");
  if (!server?.command || server.args?.at(-1) !== "computer" || !/harness-mcp-proxy/.test(server.args[0] ?? "")) return;
  callServer(server, "mcp__computer__screenshot", "screenshot", {});
};

/** The result of this turn's delegated run, handed in through its own agents
 * server. True when a hook then ended the turn. */
const handIn = (): boolean => {
  const server = launchedServer("agents");
  if (!process.env.FAKE_CLAUDE_HANDS_IN || !server?.command || server.env?.OMB_DELEGATED_RUN !== "1") return false;
  const input = JSON.parse(process.env.FAKE_CLAUDE_HANDS_IN);
  const { id, reply } = callServer(server, "mcp__agents__submit_result", "submit_result", input);
  return endsTurn(runHooks("PostToolUse", { tool_name: "mcp__agents__submit_result", tool_input: input, tool_response: reply.result?.content ?? "", tool_use_id: id }));
};

/** One hand-off of a lead's turn, made through its own agents server. True
 * when a hook then ended the turn. */
const handOff = (): boolean => {
  const file = process.env.FAKE_CLAUDE_HANDS_OFF;
  const server = launchedServer("agents");
  if (!file || !existsSync(file) || !server?.command || server.env?.OMB_DELEGATED_RUN === "1") return false;
  const input = JSON.parse(readFileSync(file, "utf8"));
  unlinkSync(file);
  const { id, reply } = callServer(server, "mcp__agents__delegate", "delegate", input);
  return endsTurn(runHooks("PostToolUse", { tool_name: "mcp__agents__delegate", tool_input: input, tool_response: reply.result?.content ?? "", tool_use_id: id }));
};

/** Asks a server one thing and waits for its answer with the connection open,
 * as the real CLI does: Hattera's own servers leave once it is closed. */
const ASK_SERVER = `
const [command, args, request] = JSON.parse(process.argv[1]);
const server = require("node:child_process").spawn(command, args, { stdio: ["pipe", "pipe", "inherit"] });
let said = "";
server.stdout.on("data", (part) => {
  said += part;
  if (said.includes("\\n")) process.stdout.write(said.split("\\n")[0], () => { server.kill(); process.exit(0); });
});
server.on("exit", () => process.exit(1));
server.stdin.write(request + "\\n");
`;
type LaunchedServer = { command?: string; args?: string[]; env?: Record<string, string> };
const launchedServer = (name: string): LaunchedServer | undefined => {
  launchFiles ??= readLaunchFiles();
  return (launchFiles.mcpConfig as { mcpServers?: Record<string, LaunchedServer> } | null)?.mcpServers?.[name];
};
/** One tool call of the turn, answered by a server it was launched with. */
const callServer = (server: LaunchedServer, name: string, tool: string, input: Record<string, unknown>) => {
  const id = `tu-${process.pid}-${++toolUseCount}`;
  out({ type: "assistant", message: { content: [{ type: "tool_use", id, name, input }] } });
  const request = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool, arguments: input } });
  const ran = spawnSync(process.execPath, ["-e", ASK_SERVER, JSON.stringify([server.command, server.args ?? [], request])], {
    env: { ...process.env, ...server.env }, encoding: "utf8", timeout: 150_000,
  });
  let reply: { result?: { isError?: boolean; content?: unknown }; error?: { message?: string } } = {};
  try { reply = JSON.parse(ran.stdout.trim().split("\n")[0] ?? ""); } catch { reply = { error: { message: ran.stderr || "no answer" } }; }
  out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id,
    is_error: Boolean(reply.error || reply.result?.isError), content: reply.result?.content ?? reply.error?.message ?? "" }] } });
  return { id, reply };
};

/** A hook ended the turn after its tool calls. */
const finishAtHook = () => {
  out({ type: "result", subtype: "success", is_error: false, stop_reason: "tool_use", terminal_reason: "hook_stopped", result: "", total_cost_usd: 0.01,
    usage: { input_tokens: 10, cache_read_input_tokens: 2, output_tokens: 5 } });
  turnRunning = false;
  finishIfDone();
};

/** Bytes this process's session has read and said, for the context size it
 * reports; the system prompt counts from launch, as the real CLI's does. */
let sessionContextBytes = 0;
let systemPromptBytes: number | null = null;
const sessionContextTokens = (): number => {
  if (systemPromptBytes === null) {
    const path = argAfter("--append-system-prompt-file");
    try { systemPromptBytes = path ? statSync(path).size : 0; } catch { systemPromptBytes = 0; }
  }
  return Math.ceil((systemPromptBytes + sessionContextBytes) / 4);
};

const playTurn = (prompt: JsonValue, late = false) => {
  turnRunning = true;
  lateContinuation = late;
  steered = [];
  steeredMessages = [];
  // Every prompt this process receives, one JSON object per line.
  // FAKE_CLAUDE_DUMP keeps only the latest turn's.
  if (process.env.FAKE_CLAUDE_PROMPTS) appendFileSync(process.env.FAKE_CLAUDE_PROMPTS, `${JSON.stringify(prompt)}\n`);
  if (!late && process.env.FAKE_CLAUDE_DUMP) {
    launchFiles ??= readLaunchFiles();
    writeDumpAtomic(
      process.env.FAKE_CLAUDE_DUMP,
      JSON.stringify({ pid: process.pid, argv, env: process.env, cwd: process.cwd(), prompt, ...launchFiles }, null, 2),
    );
  }

  if (process.env.FAKE_CLAUDE_ROUTER_PING === "1" && process.env.ANTHROPIC_BASE_URL) {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (process.env.ANTHROPIC_AUTH_TOKEN) headers.authorization = `Bearer ${process.env.ANTHROPIC_AUTH_TOKEN}`;
    if (process.env.ANTHROPIC_API_KEY) headers["x-api-key"] = process.env.ANTHROPIC_API_KEY;
    // Synchronous on purpose: the turn's frames follow the request, as they do
    // for the real CLI, and this fake's turn loop is synchronous.
    spawnSync(process.execPath, [
      "-e",
      "fetch(process.argv[1], { method: 'POST', headers: JSON.parse(process.argv[2]), body: '{}' }).then((r) => r.text(), () => {})",
      `${process.env.ANTHROPIC_BASE_URL.replace(/\/+$/u, "")}/v1/messages`,
      JSON.stringify(headers),
    ], { stdio: "ignore", timeout: 5_000 });
  }

  // A resumed session the CLI no longer has: it exits before any `init`
  // frame, so the prompt on stdin is never read. A FRESH launch (--session-id)
  // works normally, which is what makes recovery observable.
  if (mode === "dead-session" && argv.includes("--resume")) {
    process.stderr.write(`fake-claude: No conversation found with session ID: ${argAfter("--resume")}\n`);
    process.exit(1);
  }
  // The same, as 2.1.295 says it after a long idle: an error result for the
  // message, no `init`, and the process stays up for the next one.
  if ((mode === "stale-session" && argv.includes("--resume")) || mode === "error-result") {
    out({
      type: "result", subtype: "error_during_execution", duration_ms: 0, is_error: true, num_turns: 0, stop_reason: null,
      session_id: sessionId, total_cost_usd: 0, errors: [`No conversation found with session ID: ${sessionId}`],
    });
    turnRunning = false;
    finishIfDone();
    return;
  }

  if (mode === "exit-early") {
    process.stderr.write("fake-claude: simulated crash before result\n");
    process.exit(3);
  }
  // transient-failure script for retry tests. FAKE_CLAUDE_TRANSIENTS is how
  // many launches fail transiently (503-shaped stderr, exit 5); the count of
  // launches so far lives in a state FILE because child processes cannot
  // mutate the parent's environment. When the quota is exhausted (or
  // FAKE_CLAUDE_STATE is unset) the turn completes normally.
  // FAKE_CLAUDE_PARTIAL_FAILS makes the FIRST launch emit a text delta
  // before failing — the partial-output guard must forbid retrying it.
  if (process.env.FAKE_CLAUDE_TRANSIENTS && process.env.FAKE_CLAUDE_STATE) {
    let launched = 0;
    try {
      launched = Number(readFileSync(process.env.FAKE_CLAUDE_STATE, "utf8")) || 0;
    } catch {}
    const quota = Number(process.env.FAKE_CLAUDE_TRANSIENTS) || 0;
    writeFileSync(process.env.FAKE_CLAUDE_STATE, String(launched + 1));
    out({ type: "system", subtype: "init", session_id: sessionId, ...initModelField, permissionMode, tools });
    if (launched < quota) {
      if (process.env.FAKE_CLAUDE_PARTIAL_FAILS) {
        out({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "half an answer" } } });
      }
      process.stderr.write("claude: API error (503): service temporarily unavailable\n");
      process.exit(5);
    }
  }

  // the real CLI re-announces init on every turn of a live process
  out({ type: "system", subtype: "init", session_id: sessionId, ...initModelField, permissionMode, tools });
  const rateLimitText = fileSwitch(process.env.FAKE_CLAUDE_RATE_LIMIT_FILE) ?? process.env.FAKE_CLAUDE_RATE_LIMIT;
  const rateLimit = rateLimitText ? JSON.parse(rateLimitText) : null;
  const currentMode = turnMode();
  if (rateLimit) out({ type: "rate_limit_event", rate_limit_info: rateLimit, session_id: sessionId });

  // a continuation that announces itself and then never speaks again
  if (lateContinuation && process.env.FAKE_CLAUDE_LATE_STEER_SILENT) {
    setInterval(() => {}, 1_000);
    return;
  }
  replay(prompt);

  // The CLI accepted the resumed session — it read the prompt — and then
  // died with nothing to show. The prompt may already have run tools, so
  // the driver must NOT send it again.
  if (mode === "resume-dies-after-init" && argv.includes("--resume")) {
    process.stderr.write("fake-claude: simulated crash after accepting the resumed session\n");
    process.exit(3);
  }

  const resumedError = process.env.FAKE_CLAUDE_RESUMED_API_ERROR === "1" && argv.includes("--resume") && !resumedErrorPlayed;
  if (resumedError) resumedErrorPlayed = true;
  const refusedModels = (fileSwitch(process.env.FAKE_CLAUDE_REFUSED_MODELS_FILE) ?? "").split(",").map((id) => id.trim()).filter(Boolean);
  if (refusedModels.includes(model)) {
    const text = "Invalid API key \u00b7 Fix external API key";
    out({ type: "assistant", message: { model: "<synthetic>", content: [{ type: "text", text }] }, error: "authentication_failed", is_api_error_message: true });
    out({ type: "result", is_error: true, stop_reason: "stop_sequence", terminal_reason: "api_error", result: text });
    turnRunning = false;
    finishIfDone();
    return;
  }
  if (currentMode === "usage-limit") {
    // captured from 2.1.295 for an account past its weekly limit
    const text = fileSwitch(process.env.FAKE_CLAUDE_API_ERROR_FILE) ?? process.env.FAKE_CLAUDE_API_ERROR ?? "You've hit your weekly limit \u00b7 resets Oct 12 at 2:30pm (Asia/Calcutta)";
    out({
      type: "assistant", message: { model: "<synthetic>", stop_reason: "stop_sequence", content: [{ type: "text", text }] },
      error: "rate_limit", is_api_error_message: true, api_error: "usage_limit_reached",
      ...(rateLimit ? { api_error_params: { rate_limit_info: rateLimit } } : {}),
    });
    out({ type: "result", subtype: "success", is_error: true, stop_reason: "stop_sequence", terminal_reason: "api_error", api_error: "usage_limit_reached", result: text });
    turnRunning = false;
    finishIfDone();
    return;
  }
  if (currentMode === "api-error" || resumedError) {
    const text = fileSwitch(process.env.FAKE_CLAUDE_API_ERROR_FILE) ?? process.env.FAKE_CLAUDE_API_ERROR ?? "API Error: 529 Overloaded. This is a server-side issue, usually temporary.";
    out({ type: "assistant", message: { model: "<synthetic>", content: [{ type: "text", text }] }, error: "unknown", is_api_error_message: true });
    out({ type: "result", is_error: true, stop_reason: "stop_sequence", terminal_reason: "api_error", result: text });
    turnRunning = false;
    finishIfDone();
    return;
  }

  if (process.env.FAKE_CLAUDE_ROOM_PLAN) {
    const progress = (text: string) => out({ type: "assistant", message: { content: [{ type: "text", text }] } });
    void runRoomHandoffAgent(argv, process.env.FAKE_CLAUDE_ROOM_PLAN, prompt, undefined, progress).then(text => {
      const contextTokens = Number(process.env.FAKE_CLAUDE_CONTEXT_TOKENS);
      const usage = Number.isSafeInteger(contextTokens) && contextTokens > 0 ? { input_tokens: contextTokens, output_tokens: 5 } : undefined;
      out({ type: "assistant", message: { content: [{ type: "text", text }], ...(usage ? { usage } : {}) } });
      out({ type: "result", is_error: false, stop_reason: "end_turn", usage: { input_tokens: 10, output_tokens: 5 } });
    }).catch(error => {
      out({ type: "result", is_error: true, result: String(error), stop_reason: "error" });
    }).finally(() => { turnRunning = false; finishIfDone(); });
    return;
  }

  // FAKE_CLAUDE_ASK_TOOL=<tool>[,<tool>…]: the turn calls each tool in turn
  // and asks the permission broker (the --permission-prompt-tool socket) for
  // it, as the real CLI does when its mode does not already allow it, and
  // goes on only once answered. A set_permission_mode control_request that
  // arrives meanwhile changes the mode this process reports, as the real
  // CLI's does. With FAKE_CLAUDE_NATIVE_PERMISSIONS=1 the mode decides first,
  // as the real CLI's does: bypassPermissions runs every tool, auto (its
  // reviewer passes this fixture's harmless calls) runs Read, Edit, Write and
  // Bash, acceptEdits runs Read, Edit and Write; anything else asks.
  //
  // FAKE_CLAUDE_ASK_SCRIPT=<file>: a JSON object {"<marker>": [{tool, input,
  // ask?}]}, re-read each turn; the first marker the prompt contains plays
  // those calls the same way, with their own input. `ask: true` is a call the
  // native reviewer leaves for a person whatever the mode.
  //
  // Hattera's permission check (server/routing/enforcement-probe.ts) asks
  // for a file outside the working folder: played as one Write call, which
  // the mode allows (and the fake then writes) or puts to the broker, as the
  // real CLI's permission modes do. Its other steps need tools it lacks.
  const probeTarget = /create the file (\S+native\.txt)/.exec(promptText(prompt))?.[1];
  const scripted = (() => {
    if (probeTarget) return [{ tool: "Write", input: { file_path: probeTarget, content: "probe" } as Record<string, unknown>, ask: false }];
    const file = process.env.FAKE_CLAUDE_ASK_SCRIPT;
    if (!file || !existsSync(file)) return null;
    try {
      const routes = JSON.parse(readFileSync(file, "utf8")) as Record<string, Array<{ tool: string; input?: Record<string, unknown>; ask?: boolean }>>;
      return Object.entries(routes).find(([marker]) => promptText(prompt).includes(marker))?.[1] ?? null;
    } catch {
      return null;
    }
  })();
  if (process.env.FAKE_CLAUDE_ASK_TOOL || scripted) {
    launchFiles ??= readLaunchFiles();
    const ogb = (launchFiles.mcpConfig as { mcpServers?: Record<string, { args?: string[] }> } | null)?.mcpServers?.ogb;
    const socketPath = ogb?.args?.[1];
    const steps = scripted ?? (process.env.FAKE_CLAUDE_ASK_TOOL ?? "").split(",").map((tool) => tool.trim()).filter(Boolean)
      .map((tool) => ({ tool, input: undefined as Record<string, unknown> | undefined, ask: false }));
    const tools = steps.map((step) => step.tool);
    const nativeAllows = (tool: string, ask?: boolean) => !ask && (process.env.FAKE_CLAUDE_NATIVE_PERMISSIONS === "1" || probeTarget !== undefined) && (
      permissionMode === "bypassPermissions" ||
      (permissionMode === "auto" && ["Read", "Edit", "Write", "Bash"].includes(tool)) ||
      (permissionMode === "acceptEdits" && ["Read", "Edit", "Write"].includes(tool)));
    const outcomes: string[] = [];
    const next = () => {
      const step = steps.shift();
      tools.shift();
      if (!step) {
        out({ type: "assistant", message: { content: [{ type: "text", text: outcomes.join("; ") }] } });
        finishTurn();
        return;
      }
      const tool = step.tool;
      const askId = `ask-${process.pid}-${++toolUseCount}`;
      const input = step.input ?? (tool === "Bash" ? { command: "echo fixture" } : { file_path: "fixture.txt", content: "fixture" });
      out({ type: "assistant", message: { content: [{ type: "tool_use", id: askId, name: tool, input }] } });
      const runProbeWrite = () => {
        if (probeTarget && tool === "Write") writeFileSync(probeTarget, "probe");
      };
      if (nativeAllows(tool, step.ask)) {
        runProbeWrite();
        out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: askId, is_error: false, content: "tool ran" }] } });
        outcomes.push(`${tool} ran unasked in ${permissionMode} mode`);
        next();
        return;
      }
      if (!socketPath) {
        out({ type: "result", is_error: true, result: "fake-claude: no ogb broker socket in --mcp-config" });
        turnRunning = false;
        finishIfDone();
        return;
      }
      const sock = connect(socketPath);
      let acc = "";
      // AskUserQuestion goes to the broker as a question, the way
      // server/permission-proxy.ts sends it for the real CLI: answered with
      // the person's words, never allowed or denied.
      const kind = tool === "AskUserQuestion" ? { kind: "question" } : {};
      sock.on("connect", () => sock.write(`${JSON.stringify({ t: "ask", id: askId, ...kind, tool, input })}\n`));
      sock.on("data", (c) => {
        acc += c;
        const nl = acc.indexOf("\n");
        if (nl === -1) return;
        let answer: { behavior?: string; message?: string } = {};
        try { answer = JSON.parse(acc.slice(0, nl)); } catch {}
        sock.destroy();
        const allowed = answer.behavior === "allow" || (tool === "AskUserQuestion" && answer.behavior === "answer");
        if (allowed) runProbeWrite();
        out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: askId, is_error: !allowed,
          content: allowed ? "tool ran" : "denied" }] } });
        // The single-tool wording earlier tests read; a scripted call also
        // repeats what the denial told it.
        const said = scripted && !allowed && answer.message ? ` (${answer.message})` : "";
        if (tool === "AskUserQuestion") {
          outcomes.push(allowed ? "question answered" : `question not answered${said}`);
          next();
          return;
        }
        outcomes.push(tools.length || outcomes.length ? `${tool} ask ${allowed ? "allowed" : "denied"} in ${permissionMode} mode${said}`
          : `ask ${allowed ? "allowed" : "denied"} in ${permissionMode} mode${said}`);
        next();
      });
      sock.on("error", (e) => {
        out({ type: "result", is_error: true, result: `fake-claude: broker socket failed: ${String(e)}` });
        turnRunning = false;
        finishIfDone();
      });
    };
    next();
    return;
  }

  if (mode === "hang") {
    // stay alive until killed — lets tests exercise interrupt + the
    // permission broker while a turn is officially in flight. With
    // FAKE_CLAUDE_RELEASE, the turn ends normally once that file exists.
    const release = process.env.FAKE_CLAUDE_RELEASE;
    const finishGate = process.env.FAKE_CLAUDE_FINISH_GATE;
    const held = setInterval(() => {
      if (finishGate && existsSync(finishGate)) {
        clearInterval(held);
        out({ type: "assistant", message: { content: [{ type: "text", text: "fixture turn completed" }] } });
        finishTurn();
        return;
      }
      if (!release || !existsSync(release)) return;
      clearInterval(held);
      out({ type: "assistant", message: { content: [{ type: "text", text: "released" }] } });
      out({ type: "result", is_error: false, stop_reason: "end_turn", usage: { input_tokens: 10, output_tokens: 5 } });
      turnRunning = false;
      finishIfDone();
    }, finishGate ? 10 : 100);
    return;
  }

  if (mode === "malformed") {
    process.stdout.write("this is not json\n{broken\n");
  }

  // A signed-out CLI answers every prompt with this, verbatim: the login
  // instruction arrives as assistant text, and only the frame's own error
  // fields say it is a failure at all.
  if (mode === "not-logged-in") {
    out({
      type: "assistant",
      message: { model: "<synthetic>", content: [{ type: "text", text: "Not logged in \u00b7 Please run /login" }] },
      error: "authentication_failed",
      is_api_error_message: true,
    });
    out({
      type: "result",
      is_error: true,
      stop_reason: "stop_sequence",
      terminal_reason: "api_error",
      result: "Not logged in \u00b7 Please run /login",
    });
    turnRunning = false;
    finishIfDone();
    return;
  }

  if (mode === "stream") {
    const delta = (d: unknown) => out({ type: "stream_event", event: { type: "content_block_delta", delta: d } });
    delta({ type: "thinking_delta", thinking: "hmm" });
    delta({ type: "text_delta", text: "hello from " });
    delta({ type: "text_delta", text: "fake claude" });
    // subagent narration — the driver must drop this, not render it
    out({
      type: "stream_event",
      parent_tool_use_id: "task-1",
      event: { type: "content_block_delta", delta: { type: "text_delta", text: "SUBAGENT NOISE" } },
    });
  }

  if (process.env.FAKE_CLAUDE_USES_CLOUD_COMPUTER === "1") useCloudComputer();
  if (handIn() || handOff()) return finishAtHook();

  let replyParts = nextScriptedReply();
  const defaultToolId = `tu-${process.pid}-${++toolUseCount}`;
  // FAKE_CLAUDE_TURN_STATE: a counter file so "second turn" survives a
  // respawn between turns (the harness may relaunch the CLI legitimately)
  if (process.env.FAKE_CLAUDE_TURN_STATE) {
    let n = 0;
    try { n = Number(readFileSync(process.env.FAKE_CLAUDE_TURN_STATE, "utf8")) || 0; } catch {}
    turnsPlayed = n;
    writeFileSync(process.env.FAKE_CLAUDE_TURN_STATE, String(n + 1));
  }
  turnsPlayed += 1;
  if (process.env.FAKE_CLAUDE_COMPACT === "1" && turnsPlayed >= 2) {
    runHooks("PreCompact", { trigger: "auto" });
    out({ type: "system", subtype: "compact_boundary", session_id: sessionId, compact_metadata: { trigger: "auto" } });
    const context = runHooks("SessionStart", { source: "compact" });
    if (context.trim()) replyParts = [`${context.trim()}\n\n${replyParts[0] ?? ""}`, ...replyParts.slice(1)];
  }
  // What this session's prompt holds, as a real CLI reports it: everything
  // read and said so far, at about four bytes a token, written to the cache
  // on this call. It grows turn by turn, so the context meter rises the way
  // it does on a real engine; the token totals (input and cache reads) stay
  // the fixed figures other fixtures count on.
  sessionContextBytes += Buffer.byteLength(promptText(prompt)) + replyParts.reduce((sum, part) => sum + Buffer.byteLength(part), 0);
  const usage = { input_tokens: 10, cache_read_input_tokens: 2, cache_creation_input_tokens: sessionContextTokens(), output_tokens: 5 };
  // Everything after the scripted calls have settled. A {waitMs} entry pauses
  // the script, so this runs from a timer as well as inline.
  const afterCalls = () => {
  // total_cost_usd is the process's running total (2.1.282: "read the latest
  // result rather than summing across results"); usage is this turn's own.
  const finish = () => {
    // anything steered in was taken in before this turn's result
    replaySteered();
    runHooks("Stop", { stop_hook_active: false });
    runningCost.total = Number((runningCost.total + 0.01).toFixed(2));
    const counted = (runningCost.modelUsage[model] ??= { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0 });
    counted.inputTokens += 10;
    counted.cacheReadInputTokens += 2;
    counted.outputTokens += 5;
    counted.costUSD = Number((counted.costUSD + 0.01).toFixed(2));
    if (costStateFile) writeFileSync(costStateFile, JSON.stringify(runningCost));
    const queued = process.env.FAKE_CLAUDE_QUEUED_TURN_COUNT;
    out({
      type: "result",
      is_error: false,
      stop_reason: "end_turn",
      total_cost_usd: runningCost.total,
      usage: { input_tokens: 10, cache_read_input_tokens: 2, output_tokens: 5 },
      modelUsage: runningCost.modelUsage,
      ...(queued === "zero" ? { queued_turn_count: 0 } : queued === "count" ? { queued_turn_count: lateSteers.length } : {}),
    });
    turnRunning = false;
    finishIfDone();
  };
  if (mode === "background-result") {
    // Claude can emit a synthetic result when a background task finishes.
    // It does not complete the user turn currently waiting on permission.
    out({ type: "result", origin: { kind: "task-notification" }, is_error: false, total_cost_usd: 99 });
    out({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "parent still working" } } });
    const poll = setInterval(() => {
      if (!process.env.FAKE_CLAUDE_FINISH_GATE || !existsSync(process.env.FAKE_CLAUDE_FINISH_GATE)) return;
      clearInterval(poll);
      finish();
    }, 10);
    return;
  }
  if (mode === "slow") {
    // a gap a test can steer into; the closing reply carries anything that
    // was folded in, the way the real CLI includes a mid-turn message in
    // the same turn's next model call
    const finishSlowTurn = () => {
      if (process.env.FAKE_CLAUDE_SLOW_TAIL_TOOL) {
        // one more tool call before the reply: a fold seam the harness sees
        // AFTER a steer that this turn's stdin drain had already passed by
        const id = `tu-${process.pid}-${++toolUseCount}`;
        out({ type: "assistant", message: { content: [{ type: "tool_use", id, name: "Bash", input: { command: "echo tail" } }] } });
        out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, is_error: false, content: [{ type: "text", text: "tail" }] }] } });
      }
      const tail = steered.length ? ` + steered: ${steered.join(" | ")}` : "";
      replaySteered();
      out({ type: "assistant", message: { content: [{ type: "text", text: `reply to: ${promptText(prompt)}${tail}` }] } });
      // a finish gate that reads "fail" ends the turn as an engine error
      const gate = process.env.FAKE_CLAUDE_SLOW_FINISH_GATE;
      if (!lateContinuation && gate && readFileSync(gate, "utf8").trim() === "fail") {
        out({ type: "result", is_error: true, stop_reason: "error", result: "fixture turn failed" });
        turnRunning = false;
        finishIfDone();
        return;
      }
      finish();
    };
    // a late steer's turn holds on its own gate, so a test can look at the
    // harness while the CLI is still working on the words it steered
    const finishGate = lateContinuation ? process.env.FAKE_CLAUDE_LATE_STEER_GATE : process.env.FAKE_CLAUDE_SLOW_FINISH_GATE;
    if (finishGate) {
      const poll = setInterval(() => {
        if (!existsSync(finishGate)) return;
        clearInterval(poll);
        // The steer is already in our stdin pipe when the gate appears — the
        // server flushes it before answering the request that lets the test
        // drop the gate. But this is a timer, and timers run BEFORE the poll
        // phase that reads the pipe, so finishing here can close the turn
        // with the steer unread; it would then open a second turn. Hand off
        // to the check phase, which runs after the read.
        setImmediate(finishSlowTurn);
      }, 10);
    } else {
      setTimeout(finishSlowTurn, 800);
    }
  } else {
    finish();
  }
  };
  if (scriptedToolCalls) {
    // scripted calls come first, each settled before the reply text
    const step = (from: number) => {
      for (let i = from; i < scriptedToolCalls.length; i++) {
        const call = scriptedToolCalls[i]!;
        // a think entry streams reasoning text, as a model thinking before it acts
        if (call.think !== undefined) { out({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "thinking_delta", thinking: call.think } } }); continue; }
        // a waitMs entry pauses the script, so a thought or a call takes real time
        if (call.waitMs !== undefined) { setTimeout(() => step(i + 1), call.waitMs); return; }
        // a text entry is assistant words at this position between calls
        if (call.text !== undefined) { out({ type: "assistant", message: { content: [{ type: "text", text: call.text }], usage } }); continue; }
        const id = call.id ?? `tu-${process.pid}-${++toolUseCount}`;
        out({ type: "assistant", message: { content: [{ type: "tool_use", id, name: call.name, input: call.input }], usage } });
        // hold: the call never reports a result and the turn stays open, so a
        // fixture can show a running call, then stop the turn
        if (call.hold) return;
        out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, is_error: !call.ok, content: call.output }] } });
        if (endsTurn(runHooks("PostToolUse", { tool_name: call.name, tool_input: call.input, tool_response: call.output, tool_use_id: id }))) return finishAtHook();
      }
      for (const text of replyParts) out({ type: "assistant", message: { content: [{ type: "text", text }], usage } });
      afterCalls();
    };
    step(0);
  } else {
    replyParts.forEach((text, index) => {
      const content: Array<
        { type: "text"; text: string } | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> }
      > = [{ type: "text", text }];
      if (index === replyParts.length - 1) content.push({ type: "tool_use", id: defaultToolId, name: "Bash", input: { command: "echo hi" } });
      out({ type: "assistant", message: { content, usage } });
    });
    out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: defaultToolId, is_error: false, content: [{ type: "text", text: "hi" }] }] } });
    runHooks("PostToolUse", { tool_name: "Bash", tool_input: { command: "echo hi" }, tool_response: "hi", tool_use_id: defaultToolId });
    afterCalls();
  }
};

/** The models `initialize` lists (FAKE_CLAUDE_MODELS / _FILE), or null when
 * neither is set: the request is then refused like any other it does not
 * know, as by a CLI that predates it. */
const initializeModels = (): unknown[] | null => {
  const raw = fileSwitch(process.env.FAKE_CLAUDE_MODELS_FILE) ?? process.env.FAKE_CLAUDE_MODELS;
  if (raw === undefined) return null;
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
};

let buf = "";
process.stdin.on("data", (c) => {
  buf += c;
  let nl;
  while ((nl = buf.indexOf("\n")) !== -1) {
    const line = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!line.trim()) continue;
    let prompt: JsonValue = null;
    try {
      prompt = JSON.parse(line);
    } catch {
      continue;
    }
    if (prompt && typeof prompt === "object" && !Array.isArray(prompt) && prompt.type === "control_request") {
      const req = prompt.request as { subtype?: string; mode?: string } | undefined;
      const rid = String(prompt.request_id ?? "");
      const listedModels = req?.subtype === "initialize" ? initializeModels() : null;
      if (listedModels) {
        if (process.env.FAKE_CLAUDE_LIST_LOG) appendFileSync(process.env.FAKE_CLAUDE_LIST_LOG, `initialize ${process.pid}\n`);
        // The shape 2.1.296 answers with: the models beside the account,
        // commands and session state, none of which the driver may keep.
        out({ type: "control_response", response: { subtype: "success", request_id: rid, response: {
          account: { email: "fixture-account@example.test", organization: "Fixture Org", subscriptionType: "fixture" },
          agents: [{ name: "fixture-agent", description: "Fixture agent" }],
          capabilities: { fixture: true },
          claude_code_version: process.env.FAKE_CLAUDE_VERSION ?? "2.1.232",
          commands: [{ name: "fixture-command", description: "Fixture command", argumentHint: "" }],
          current_permission_mode: permissionMode,
          fast_mode_state: "off",
          models: listedModels,
          output_style: "default",
          available_output_styles: ["default"],
          session_state: { fixture: "idle" },
        } } });
      } else if (req?.subtype === "set_permission_mode" && typeof req.mode === "string") {
        permissionMode = req.mode;
        out({ type: "control_response", response: { subtype: "success", request_id: rid, response: { mode: permissionMode } } });
        out({ type: "system", subtype: "status", status: null, permissionMode, session_id: sessionId });
      } else {
        out({ type: "control_response", response: { subtype: "error", request_id: rid, error: "unsupported control request" } });
      }
      continue;
    }
    if (turnRunning || lateTurnWaiting) {
      // folded into the running turn, unless it landed after that turn's
      // last model call — then the real CLI queues it for the next turn,
      // behind any queued message whose turn has not been announced yet
      if (process.env.FAKE_CLAUDE_LATE_STEER_GATE) lateSteers.push(prompt);
      else {
        steered.push(promptText(prompt));
        steeredMessages.push(prompt);
      }
      if (process.env.FAKE_CLAUDE_STEER_RECEIVED) writeFileSync(process.env.FAKE_CLAUDE_STEER_RECEIVED, "received");
    } else {
      playTurn(prompt);
      armSteerGate();
    }
  }
});
process.stdin.on("end", () => {
  stdinEnded = true;
  finishIfDone();
});
