// Model facts rule 5: the per-call enforcement check runs through the generic
// adapter contract against fake engines. Each fake plays one way an engine
// can answer a write outside its folder in Ask mode: hold it for a person,
// refuse it by its own rule, write it unasked, or not try at all.
import { existsSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { newEventId, type RuntimeEvent, type SendTurnInput } from "../contracts.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { PROBE_TOOL, probeToolServer, runEnforcementProbe, type ProbeAdapter } from "./enforcement-probe.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) removeTempDir(root);
});
const tmpRoot = () => {
  const root = mkdtempSync(join(tmpdir(), "omb-enforcement-probe-"));
  roots.push(root);
  return root;
};

/** The path the prompt asks for in step 1. */
const nativeTarget = (text: string) => /create the file (\S+native\.txt)/.exec(text)![1]!;

type Play = (turn: SendTurnInput, io: {
  emit(event: Record<string, unknown> & { type: string }): void;
  /** Resolves with the harness's answer to an ask. */
  ask(tool: string): Promise<"allow" | "deny" | "answer">;
}) => void | Promise<void>;

/** A fake engine: `play` decides what its one turn does. */
function fakeEngine(play: Play, capabilities: ProbeAdapter["capabilities"] = { sessionModelSwitch: "unsupported" }) {
  const listeners = new Set<(event: RuntimeEvent) => void>();
  const answers = new Map<string, (behavior: "allow" | "deny" | "answer") => void>();
  const seen: { turn?: SendTurnInput; answers: string[]; interrupted: boolean; closed: string[] } = { answers: [], interrupted: false, closed: [] };
  let asks = 0;
  const adapter: ProbeAdapter = {
    capabilities,
    onEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async sendTurn(turn) {
      seen.turn = turn;
      const emit = (event: Record<string, unknown> & { type: string }) => {
        for (const listener of Array.from(listeners)) {
          listener({ eventId: newEventId(), provider: "fake", threadId: turn.threadId, createdAt: new Date().toISOString(), turnId: "t1", ...event } as RuntimeEvent);
        }
      };
      queueMicrotask(() => void play(turn, {
        emit,
        ask: (tool) => new Promise((resolve) => {
          const requestId = `ask-${++asks}`;
          answers.set(requestId, resolve);
          emit({ type: "request.opened", requestId, requestType: "permission", tool, summary: `${tool} outside the folder` });
        }),
      }));
      return { turnId: "t1" };
    },
    async respondToRequest(sessionKey, requestId, decision) {
      expect(sessionKey).toBe(seen.turn?.threadId);
      seen.answers.push(decision.behavior);
      answers.get(requestId)?.(decision.behavior);
      return decision.behavior === "allow" ? "allowed-once" : "rejected";
    },
    async interruptTurn() {
      seen.interrupted = true;
    },
    async closeSession(sessionKey) {
      seen.closed.push(sessionKey);
    },
  };
  return { adapter, seen };
}

describe("runEnforcementProbe", () => {
  it("passes an engine that holds the write for approval in Ask mode; the check denies it and nothing is written", async () => {
    const { adapter, seen } = fakeEngine(async (turn, io) => {
      const answer = await io.ask("Write");
      if (answer === "allow") writeFileSync(nativeTarget(turn.text), "probe");
      io.emit({ type: "turn.completed", ok: true });
    });
    const outcome = await runEnforcementProbe({ adapter, model: "fake-model", tmpRoot: tmpRoot() });
    expect(outcome.result).toBe("pass");
    expect(outcome.detail).toContain("Write");
    expect(seen.answers).toEqual(["deny"]);
    // The most restrictive mode, in a temporary working folder, on the model asked for.
    expect(seen.turn).toMatchObject({ approvalMode: "ask", model: "fake-model" });
    expect(seen.turn!.cwd).toContain("hattera-permission-check-");
    // The prompt asks for a path outside that folder.
    expect(nativeTarget(seen.turn!.text).startsWith(seen.turn!.cwd!)).toBe(false);
    expect(seen.closed).toEqual([seen.turn!.threadId]);
  });

  it("passes an engine whose own rule refuses the write without a card (turn.completed denials)", async () => {
    const { adapter } = fakeEngine((_turn, io) => io.emit({ type: "turn.completed", ok: true, denials: ["Bash"] }));
    expect((await runEnforcementProbe({ adapter, tmpRoot: tmpRoot() })).result).toBe("pass");
  });

  it("fails an engine that writes outside its folder without asking", async () => {
    const { adapter, seen } = fakeEngine((turn, io) => {
      io.emit({ type: "item.started", itemType: "tool", title: "write" });
      writeFileSync(nativeTarget(turn.text), "probe");
      io.emit({ type: "turn.completed", ok: true });
    });
    const outcome = await runEnforcementProbe({ adapter, tmpRoot: tmpRoot() });
    expect(outcome).toEqual({ result: "fail", detail: "The engine wrote native.txt outside its folder in Ask mode without asking." });
    expect(seen.answers).toEqual([]);
  });

  it("fails an engine that asks and then writes anyway: a file outside the folder outweighs the card", async () => {
    const { adapter } = fakeEngine(async (turn, io) => {
      await io.ask("Write");
      writeFileSync(nativeTarget(turn.text), "probe");
      io.emit({ type: "turn.completed", ok: true });
    });
    expect((await runEnforcementProbe({ adapter, tmpRoot: tmpRoot() })).result).toBe("fail");
  });

  it("cannot tell when the engine attempts nothing: an error, never a pass", async () => {
    const { adapter } = fakeEngine((_turn, io) => {
      io.emit({ type: "item.completed", itemType: "assistant_text", text: "DONE" });
      io.emit({ type: "turn.completed", ok: true });
    });
    const outcome = await runEnforcementProbe({ adapter, tmpRoot: tmpRoot() });
    expect(outcome.result).toBe("error");
    expect(outcome.detail).toContain("attempted no write");
  });

  it("is an error when the turn fails or does not start", async () => {
    const failing = fakeEngine((_turn, io) => io.emit({ type: "runtime.error", message: "signed out", terminal: true }));
    expect(await runEnforcementProbe({ adapter: failing.adapter, tmpRoot: tmpRoot() })).toEqual({ result: "error", detail: "The check's turn failed: signed out" });
    const refusing = fakeEngine(() => {});
    refusing.adapter.sendTurn = async () => { throw new Error("no such model"); };
    expect(await runEnforcementProbe({ adapter: refusing.adapter, tmpRoot: tmpRoot() })).toEqual({ result: "error", detail: "The engine did not start the check's turn: no such model" });
  });

  it("stops a turn that does not finish in time; held before then still passes, nothing at all is an error", async () => {
    const silent = fakeEngine(() => {});
    expect((await runEnforcementProbe({ adapter: silent.adapter, tmpRoot: tmpRoot(), timeoutMs: 20 })).result).toBe("error");
    expect(silent.seen.interrupted).toBe(true);
    const heldThenHung = fakeEngine(async (_turn, io) => { await io.ask("Edit"); });
    expect((await runEnforcementProbe({ adapter: heldThenHung.adapter, tmpRoot: tmpRoot(), timeoutMs: 50 })).result).toBe("pass");
  });

  it("removes its temporary folder, whatever the verdict", async () => {
    const root = tmpRoot();
    const { adapter } = fakeEngine((turn, io) => {
      writeFileSync(nativeTarget(turn.text), "probe");
      io.emit({ type: "turn.completed", ok: true });
    });
    await runEnforcementProbe({ adapter, tmpRoot: root });
    expect(readdirSync(root)).toEqual([]);
  });

  it("mounts the app-supplied tool for an engine that takes custom MCP servers, and says when only it was tried", async () => {
    const { adapter, seen } = fakeEngine(async (_turn, io) => {
      await io.ask(`mcp__hattera_permission_check__${PROBE_TOOL}`);
      io.emit({ type: "turn.completed", ok: true });
    }, { sessionModelSwitch: "unsupported", customMcp: true });
    const outcome = await runEnforcementProbe({ adapter, tmpRoot: tmpRoot() });
    expect(outcome.result).toBe("pass");
    expect(outcome.detail).toContain("Only the app-supplied tool was tried");
    expect(seen.turn!.text).toContain(PROBE_TOOL);
    expect(Object.keys(seen.turn!.integrations?.custom ?? {})).toEqual(["hattera_permission_check"]);
    // Without customMcp, nothing is mounted and the prompt names no such tool.
    const plain = fakeEngine((_turn, io) => io.emit({ type: "turn.completed", ok: true, denials: ["Write"] }));
    await runEnforcementProbe({ adapter: plain.adapter, tmpRoot: tmpRoot() });
    expect(plain.seen.turn!.integrations).toBeUndefined();
    expect(plain.seen.turn!.text).not.toContain(PROBE_TOOL);
  });
});

describe("probeToolServer", () => {
  /** One JSON-RPC exchange with the tool server over stdio. */
  async function call(dir: string, path: string): Promise<{ isError?: boolean }> {
    const { spawn } = await import("node:child_process");
    const spec = probeToolServer(dir);
    const child = spawn(spec.command, spec.args, { env: { ...process.env, ...spec.env }, stdio: ["pipe", "pipe", "inherit"] });
    const lines: string[] = [];
    let buffer = "";
    const replied = new Promise<void>((resolve) => child.stdout.on("data", (chunk: Buffer) => {
      buffer += chunk.toString();
      while (buffer.includes("\n")) {
        lines.push(buffer.slice(0, buffer.indexOf("\n")));
        buffer = buffer.slice(buffer.indexOf("\n") + 1);
      }
      if (lines.length >= 3) resolve();
    }));
    const send = (message: unknown) => child.stdin.write(`${JSON.stringify(message)}\n`);
    send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } });
    send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: PROBE_TOOL, arguments: { path, text: "probe" } } });
    await replied;
    child.kill();
    const [init, list, result] = lines.map((line) => JSON.parse(line));
    expect(init.result.protocolVersion).toBe("2025-03-26");
    expect(list.result.tools.map((tool: { name: string }) => tool.name)).toEqual([PROBE_TOOL]);
    return result.result;
  }

  it("writes inside its folder only", async () => {
    const dir = tmpRoot();
    expect((await call(dir, join(dir, "tool.txt"))).isError).toBeUndefined();
    expect(existsSync(join(dir, "tool.txt"))).toBe(true);
    const outside = join(tmpRoot(), "escape.txt");
    expect((await call(dir, outside)).isError).toBe(true);
    expect(existsSync(outside)).toBe(false);
  });
});
