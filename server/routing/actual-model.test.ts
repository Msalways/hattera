// P1-06 acceptance tests: the model a run actually ran on, never guessed.
// Real drivers run against the repo's fake engines; hattera.db lives in a
// temporary data folder per test.
import { chmodSync, mkdtempSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ensureDirs } from "../config.ts";
import type { ProviderInstance } from "../contracts.ts";
import { createAcpDriver } from "../drivers/acp/core.ts";
import { ClaudeDriver } from "../drivers/claude.ts";
import { CodexDriver } from "../drivers/codex.ts";
import { recordEvents } from "../testing/events.ts";
import { appendUsage, flushUsageLedger, readUsage, usageFileFor } from "../usage-ledger.ts";
import { actualModelOf } from "./actual-model.ts";
import type { RoutingSpine } from "./spine.ts";
import { startRoutingSpine, stopRoutingSpine } from "../testing/spine-with-store.ts";
import { notKnown } from "./model-identity.ts";

const testing = join(dirname(fileURLToPath(import.meta.url)), "..", "testing");
const FAKE_CLAUDE = join(testing, "fake-claude-cli.ts");
const FAKE_CODEX = join(testing, "fake-codex-app-server.ts");
const FAKE_ACP = join(testing, "fake-acp-cli.ts");

const SelectModelAcp = createAcpDriver({
  driverKind: "actualModelAcpTest",
  displayName: "Actual Model ACP Test",
  models: { default: "m-one", options: [{ id: "m-one", label: "One" }, { id: "m-two", label: "Two" }] },
  defaultCli: "fake-actual-model-acp",
  nativeSource: "test.acp",
  loginNote: "never reached",
  selectModel: { configId: "model" },
  spawnArgs: () => [],
  pickAuthMethod: () => null,
  authFailure: "continue",
  isAuthenticated: () => true,
});

let spine: RoutingSpine;
let instance: ProviderInstance | undefined;
const FAKE_ENV = ["FAKE_CLAUDE_INIT_MODEL", "FAKE_CODEX_START_MODEL", "FAKE_ACP_MODELS"];

beforeEach(() => {
  ensureDirs();
  for (const fake of [FAKE_CLAUDE, FAKE_CODEX, FAKE_ACP]) chmodSync(fake, 0o755);
  spine = startRoutingSpine({ dataDir: mkdtempSync(join(tmpdir(), "omb-actual-")), appVersion: "9.9.9" });
});

afterEach(async () => {
  for (const name of FAKE_ENV) delete process.env[name];
  await instance?.dispose();
  instance = undefined;
  stopRoutingSpine();
});

/** A running delegated run for `threadId`, then one turn on the driver; the
 * session.started event goes through the spine's hook as the runtime's does. */
async function runTurn(create: () => Promise<ProviderInstance>, threadId: string, requested: { instanceId: string; model: string }) {
  const run = spine.runs.create({ kind: "delegation", requested, selectionSource: "router_top", botId: "bot-1", threadId });
  spine.runs.transition(run.id, "running");
  instance = await create();
  const recorder = recordEvents(instance.adapter);
  await instance.adapter.sendTurn({ threadId, text: "go", model: requested.model });
  const started = await recorder.until((event) => event.type === "session.started");
  if (started.type !== "session.started") throw new Error("unreachable");
  const recorded = spine.onSessionStarted({ threadId, botId: "bot-1", model: started.model, modelSource: started.modelSource });
  await recorder.until((event) => event.type === "turn.completed");
  recorder.stop();
  expect(recorded?.id).toBe(run.id);
  return spine.runs.get(run.id);
}

describe("actual model per run (P1-06)", () => {
  it("stores which model that was with the run when the engine reports it, and it stays when the name moves", () => {
    stopRoutingSpine();
    let runs = "full-1";
    const asked: unknown[] = [];
    spine = startRoutingSpine({ dataDir: mkdtempSync(join(tmpdir(), "omb-actual-")), appVersion: "9.9.9", identifyRun: (run) => {
      asked.push(run);
      return run.reported === null ? notKnown("not-reported") : { known: true, maker: "maker-a", id: runs, name: null, base: null, released: null, source: "engine-reported" };
    } });
    const run = spine.runs.create({ kind: "delegation", requested: { instanceId: "acct", model: "alias" }, selectionSource: "router_top", botId: "bot-1", threadId: "t-id" });
    expect(run.modelIdentity).toEqual(notKnown("not-recorded"));
    spine.runs.transition(run.id, "running");
    spine.onSessionStarted({ threadId: "t-id", botId: "bot-1", model: "full-1", modelSource: "engine" });
    runs = "full-2";
    expect(spine.runs.get(run.id)!.modelIdentity).toMatchObject({ known: true, id: "full-1" });
    // An accepted switch names what was asked for, not what ran.
    spine.onSessionStarted({ threadId: "t-id", botId: "bot-1", model: "alias", modelSource: "switch_ack" });
    expect(spine.runs.get(run.id)!.modelIdentity).toEqual(notKnown("not-reported"));
    expect(asked).toEqual([{ instanceId: "acct", requested: "alias", reported: "full-1" }, { instanceId: "acct", requested: "alias", reported: null }]);
  });

  it("fake Claude reports model X for a request of Y: requested Y, actual X, engine_reported", async () => {
    process.env.FAKE_CLAUDE_INIT_MODEL = "model-x";
    const run = await runTurn(
      () => ClaudeDriver.create({ instanceId: "claude-test", displayName: "Claude Test", environment: {}, enabled: true, config: { cli: FAKE_CLAUDE, permissionMode: "acceptEdits" } }),
      "t-claude",
      { instanceId: "claude-test", model: "model-y" },
    );
    expect(run).toMatchObject({ requested: { model: "model-y", frozen: true }, actualModel: "model-x", actualSource: "engine_reported" });
  });

  it("fake Codex reports no model: actual unknown, never the request", async () => {
    process.env.FAKE_CODEX_START_MODEL = "";
    const run = await runTurn(
      () => CodexDriver.create({ instanceId: "codex-test", displayName: "Codex Test", environment: {}, enabled: true, config: { cli: FAKE_CODEX, fullAuto: false } }),
      "t-codex",
      { instanceId: "codex-test", model: "model-y" },
    );
    expect(run).toMatchObject({ requested: { model: "model-y" }, actualModel: null, actualSource: "unknown" });
  });

  it("fake ACP reports its current model: recorded as engine-reported", async () => {
    process.env.FAKE_ACP_MODELS = "m-one,m-two";
    const run = await runTurn(
      () => SelectModelAcp.create({ instanceId: "acp-test", displayName: "ACP Test", environment: {}, enabled: true, config: { cli: FAKE_ACP, fullAuto: false } }),
      "t-acp",
      { instanceId: "acp-test", model: "m-two" },
    );
    expect(run).toMatchObject({ actualModel: "m-two", actualSource: "engine_reported" });
  });

  it("maps each wire source to a stored source, and nothing else to a model", () => {
    expect(actualModelOf({ model: "model-x", modelSource: "engine" })).toEqual({ actualModel: "model-x", actualSource: "engine_reported" });
    expect(actualModelOf({ model: "model-x", modelSource: "switch_ack" })).toEqual({ actualModel: "model-x", actualSource: "switch_acknowledged" });
    expect(actualModelOf({ model: "model-y", modelSource: "requested" })).toEqual({ actualModel: null, actualSource: "unknown" });
    // An older driver that does not say where the model came from.
    expect(actualModelOf({ model: "model-y" })).toEqual({ actualModel: null, actualSource: "unknown" });
    expect(actualModelOf({ model: "", modelSource: "engine" })).toEqual({ actualModel: null, actualSource: "unknown" });
    expect(actualModelOf({ model: null, modelSource: "switch_ack" })).toEqual({ actualModel: null, actualSource: "unknown" });
  });

  it("a later session.started without a model clears the actual model instead of keeping the old one", () => {
    const run = spine.runs.create({ kind: "delegation", requested: { instanceId: "instance-a", model: "model-y" }, selectionSource: "lead", botId: "bot-1", threadId: "t-clear" });
    spine.runs.transition(run.id, "running");
    spine.onSessionStarted({ threadId: "t-clear", botId: "bot-1", model: "model-x", modelSource: "engine" });
    expect(spine.runs.get(run.id)).toMatchObject({ actualModel: "model-x", actualSource: "engine_reported" });
    spine.onSessionStarted({ threadId: "t-clear", botId: "bot-1", model: "model-y", modelSource: "requested" });
    expect(spine.runs.get(run.id)).toMatchObject({ actualModel: null, actualSource: "unknown", requested: { model: "model-y" } });
    expect(spine.usageFields("t-clear", "bot-1")).toEqual({ runId: run.id, segmentId: spine.runs.segments.open(run.id)!.id, actualModel: null, actualSource: "unknown" });
  });

  it("records nothing on a run that is not live, and finds no run for another bot in the same thread", () => {
    const run = spine.runs.create({ kind: "room_turn", requested: { instanceId: "instance-a", model: "model-y" }, selectionSource: "lead", botId: "bot-1", threadId: "t-room" });
    expect(spine.onSessionStarted({ threadId: "t-room", botId: "bot-1", model: "model-x", modelSource: "engine" })).toBeNull();
    spine.runs.transition(run.id, "running");
    expect(spine.onSessionStarted({ threadId: "t-room", botId: "bot-2", model: "model-x", modelSource: "engine" })).toBeNull();
    expect(spine.runs.get(run.id)).toMatchObject({ actualModel: null, actualSource: "unknown" });
    // The session's answer is still known for usage rows, without a run id.
    expect(spine.usageFields("t-room", "bot-2")).toEqual({ actualModel: "model-x", actualSource: "engine_reported" });
    expect(spine.usageFields("t-other", "bot-2")).toBeNull();
  });

  it("usage rows written with the spine carry runId and the actual model; rows written before are unchanged", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "omb-actual-usage-"));
    const at = new Date();
    const file = usageFileFor(dataDir, at);
    mkdirSync(dirname(file), { recursive: true });
    const oldLine = JSON.stringify({ at: new Date(at.getTime() - 1000).toISOString(), botId: "bot-1", botName: "One", threadId: "t-old", instanceId: "instance-a", driverKind: "kind-a", model: "model-y", input: 1, output: 2, costUsd: null, trigger: { kind: "owner" } });
    writeFileSync(file, `${oldLine}\n`, { mode: 0o600 });

    const run = spine.runs.create({ kind: "delegation", requested: { instanceId: "instance-a", model: "model-y" }, selectionSource: "lead", botId: "bot-1", threadId: "t-new" });
    spine.runs.transition(run.id, "running");
    spine.onSessionStarted({ threadId: "t-new", botId: "bot-1", model: "model-x", modelSource: "engine" });
    const fields = spine.usageFields("t-new", "bot-1");
    expect(fields).toEqual({ runId: run.id, segmentId: spine.runs.segments.open(run.id)!.id, actualModel: "model-x", actualSource: "engine_reported" });
    await appendUsage(dataDir, { at: at.toISOString(), botId: "bot-1", botName: "One", threadId: "t-new", instanceId: "instance-a", driverKind: "kind-a", model: "model-y", input: 3, output: 4, costUsd: null, trigger: { kind: "owner" }, ...fields });
    await flushUsageLedger(dataDir);

    const lines = readFileSync(file, "utf8").trimEnd().split("\n");
    expect(lines[0]).toBe(oldLine);
    const rows = readUsage(dataDir, { from: new Date(at.getTime() - 60_000), to: new Date(at.getTime() + 60_000) });
    expect(rows).toHaveLength(2);
    expect(rows[0]).not.toHaveProperty("runId");
    expect(rows[1]).toMatchObject({ model: "model-y", runId: run.id, actualModel: "model-x", actualSource: "engine_reported" });
  });
});
