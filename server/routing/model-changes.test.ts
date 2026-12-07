// P1-09 acceptance tests: the ModelChange ledger, its single writer, and the
// v1 import. The store is the real one in the test's own data folder; the
// spine opens hattera.db in a separate temporary folder.
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { DATA_DIR } from "../config.ts";
import type { ModelSelection } from "../contracts.ts";
import { Store } from "../store.ts";
import { createModelChanges, type ModelChanges, type V1ModelState } from "./model-changes.ts";
import { startRoutingSpine, stopRoutingSpine, type RoutingSpine } from "./spine.ts";

// Neutral placeholders: routing code and its tests name no real engine.
const sel = (instanceId: string, model: string): ModelSelection => ({ instanceId, model });
const ONE = sel("instance-a", "model-1");
const TWO = sel("instance-a", "model-2");
const THREE = sel("instance-b", "model-3");
const FOUR = sel("instance-b", "model-4");
const FIVE = sel("instance-c", "model-5");

beforeEach(() => rmSync(DATA_DIR, { recursive: true, force: true }));
afterEach(() => stopRoutingSpine());

function stateOf(store: Store, workspaceDefault?: ModelSelection, newBotDefault?: ModelSelection): () => V1ModelState {
  return () => ({ bots: store.bots, ...(workspaceDefault ? { workspaceDefault } : {}), ...(newBotDefault ? { newBotDefault } : {}) });
}

/** Three bots and four threads holding their own models. */
function fixture(): { store: Store; threads: string[]; bots: string[] } {
  const store = new Store(() => ONE);
  const a = store.createBot({ modelSelection: ONE }, { seedMessages: false });
  const b = store.createBot({ modelSelection: TWO }, { seedMessages: false });
  const c = store.createBot({ modelSelection: ONE }, { seedMessages: false });
  const own: [string, ModelSelection][] = [[a.id, THREE], [a.id, FOUR], [b.id, FIVE], [c.id, TWO]];
  const threads = own.map(([botId, selection]) => {
    const task = store.createTask(botId, "own model", false)!;
    store.patchTask(botId, task.threadId, { modelSelection: selection });
    return task.threadId;
  });
  return { store, threads, bots: [a.id, b.id, c.id] };
}

function boot(store: Store, now: () => number, workspaceDefault: ModelSelection = ONE, dataDir = mkdtempSync(join(tmpdir(), "omb-changes-"))): { spine: RoutingSpine; dataDir: string } {
  const spine = startRoutingSpine({ dataDir, appVersion: "9.9.9", v1Models: stateOf(store, workspaceDefault, workspaceDefault), now });
  return { spine, dataDir };
}

function writerFor(store: Store, spine: () => RoutingSpine | null): ModelChanges {
  return createModelChanges({ store, workspaceDefault: () => ONE, ledger: () => spine()?.modelChanges ?? null });
}

describe("v1 import (P1-09)", () => {
  it("imports every bot default, thread model and the workspace default as pool entries and migration rows dated at import", () => {
    const { store } = fixture();
    const at = Date.parse("2026-12-07T12:00:00.000Z");
    const { spine } = boot(store, () => at);
    const keys = spine.pool.list([]).entries.map((entry) => `${entry.instanceId}/${entry.model}`).sort();
    expect(keys).toEqual(["instance-a/model-1", "instance-a/model-2", "instance-b/model-3", "instance-b/model-4", "instance-c/model-5"]);
    expect(spine.pool.list([]).entries.every((entry) => entry.addedReason === "migration")).toBe(true);
    const rows = spine.modelChanges.list();
    expect(rows).toHaveLength(8);
    expect(rows.filter((row) => row.scope === "bot")).toHaveLength(3);
    expect(rows.filter((row) => row.scope === "thread")).toHaveLength(4);
    expect(rows.filter((row) => row.scope === "workspace")).toHaveLength(1);
    for (const row of rows) {
      expect(row).toMatchObject({ source: "migration", from: null, at, reason: "state found at import", runId: null });
    }
    expect(rows.find((row) => row.scope === "workspace")?.to).toEqual(ONE);
    // Nobody knows who chose a thread's model in v1.
    const thread = rows.find((row) => row.scope === "thread")!;
    expect(spine.modelChanges.selectionSource("thread", thread.scopeId)).toBe("legacy-unknown");
  });

  it("adds nothing on a second boot", () => {
    const { store } = fixture();
    const first = boot(store, () => 1_000);
    const version = first.spine.pool.version();
    stopRoutingSpine();
    const { spine } = boot(store, () => 2_000, ONE, first.dataDir);
    expect(spine.modelChanges.list()).toHaveLength(8);
    expect(spine.pool.version()).toBe(version);
  });

  it("imports a new-bot default only when it differs from the workspace default", () => {
    const store = new Store(() => ONE);
    store.createBot({ modelSelection: ONE }, { seedMessages: false });
    const spine = startRoutingSpine({ dataDir: mkdtempSync(join(tmpdir(), "omb-changes-")), appVersion: "9.9.9", v1Models: stateOf(store, ONE, THREE) });
    const workspace = spine.modelChanges.list().filter((row) => row.scope === "workspace");
    expect(workspace.map((row) => [row.scopeId, row.to])).toEqual([["default", ONE], ["new-bot-default", THREE]]);
  });
});

describe("the single writer (P1-09)", () => {
  it("writes one person row for a person's pick, one recovery row for a recovery switch, one heal row for heal", () => {
    const { store, bots, threads } = fixture();
    const { spine } = boot(store, () => 5_000);
    const writer = writerFor(store, () => spine);
    const imported = spine.modelChanges.list().length;
    const plain = store.createTask(bots[0], "plain", false)!.threadId;

    writer.switchThreadModel({ source: "person", actor: "owner" }, bots[0], plain, FIVE, false, false);
    writer.switchThreadModel({ source: "recovery", actor: "automatic-recovery", reason: "engine could not start" }, bots[0], threads[0], FOUR, false, false);
    writer.followBot({ source: "heal", actor: "healThreadModel", reason: "model unavailable" }, bots[0], [threads[1]]);

    const rows = spine.modelChanges.list().slice(imported);
    expect(rows.map((row) => [row.source, row.scope, row.from, row.to])).toEqual([
      ["person", "thread", null, FIVE],
      ["recovery", "thread", THREE, FOUR],
      ["heal", "thread", FOUR, null],
    ]);
    expect(rows[0].scopeId).toBe(`${bots[0]}/${plain}`);
    expect(rows[1].reason).toBe("engine could not start");
    expect(store.taskByThread(bots[0], plain)?.modelSelection).toEqual(FIVE);
  });

  it("writes one bot row when a pick also becomes the bot's model, and none when nothing changes", () => {
    const { store, bots } = fixture();
    const { spine } = boot(store, () => 5_000);
    const writer = writerFor(store, () => spine);
    const imported = spine.modelChanges.list().length;
    const thread = store.createTask(bots[1], "plain", false)!.threadId;
    writer.switchThreadModel({ source: "person", actor: "owner" }, bots[1], thread, THREE, true, false);
    writer.followBot({ source: "person", actor: "owner" }, bots[1], [thread]);
    const rows = spine.modelChanges.list().slice(imported);
    expect(rows.map((row) => [row.source, row.scope, row.scopeId, row.from, row.to])).toEqual([["person", "bot", bots[1], TWO, THREE]]);
  });

  it("records any other setter through change(), one row per changed scope", () => {
    const { store, bots } = fixture();
    const { spine } = boot(store, () => 5_000);
    const writer = writerFor(store, () => spine);
    const imported = spine.modelChanges.list().length;
    writer.change({ source: "policy", actor: "unset-default" }, () => store.applyModelDefault(bots[2], FIVE));
    expect(spine.modelChanges.list().slice(imported).map((row) => [row.source, row.scope, row.to])).toEqual([["policy", "bot", FIVE]]);
  });

  it("changes the store exactly as before while the spine is off, and records nothing", () => {
    const { store, bots } = fixture();
    const writer = writerFor(store, () => null);
    const thread = store.createTask(bots[0], "plain", false)!.threadId;
    writer.switchThreadModel({ source: "person", actor: "owner" }, bots[0], thread, FIVE, false, false);
    expect(store.taskByThread(bots[0], thread)?.modelSelection).toEqual(FIVE);
  });

  it("refuses to edit or delete a recorded change", () => {
    const { store } = fixture();
    const { spine } = boot(store, () => 5_000);
    expect(() => spine.hdb.db.prepare("UPDATE model_changes SET reason = 'x'").run()).toThrow(/append-only/);
    expect(() => spine.hdb.db.prepare("DELETE FROM model_changes").run()).toThrow(/append-only/);
  });
});

describe("no other model writer (P1-09, model-routing migration step 9)", () => {
  it("lets only model-changes.ts call switchTaskModel or followBotModel", () => {
    const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
    const callers: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        if (name === "node_modules" || name.startsWith(".")) continue;
        const path = join(dir, name);
        if (statSync(path).isDirectory()) walk(path);
        else if (/\.(?:ts|tsx|vue|mjs|js)$/.test(name) && !/\.test\.|\.e2e\./.test(name)) {
          const code = readFileSync(path, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
          if (/\.(?:switchTaskModel|followBotModel)\s*\(/.test(code)) callers.push(relative(root, path).split(sep).join("/"));
        }
      }
    };
    for (const folder of ["server", "src", "shared"]) walk(join(root, folder));
    expect(callers).toEqual(["server/routing/model-changes.ts"]);
  });
});
