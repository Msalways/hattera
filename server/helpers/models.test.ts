// The model a helper runs on, over a real hattera.db: the level's first model
// whose engine has a plain text call, on whatever provider that is.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { ProviderInstance, TextGenerationOptions } from "../contracts.ts";
import type { SelectableInstance } from "../default-model-selection.ts";
import { openHdb, type Hdb } from "../hdb/open.ts";
import type { BookedUsage } from "../one-text-call.ts";
import { routerWorld } from "../routing/lead-routing.ts";
import { noMatchFacts } from "../routing/match-record.ts";
import { createModelChangeLedger } from "../routing/model-changes.ts";
import { createPoolStore } from "../routing/pool.ts";
import { createRoleStore } from "../routing/roles.ts";
import { createRouteDecisionStore } from "../routing/route-decisions.ts";
import { UNKNOWN_HEADROOM } from "../routing/router.ts";
import { saveLevels } from "../testing/pool-admission.ts";
import { perLevel, type Level } from "../../shared/routing.ts";
import { helperModel, type HelperModelDeps } from "./models.ts";

const opened: Hdb[] = [];
afterEach(() => { for (const hdb of opened.splice(0)) hdb.close(); });

type CallName = "generateText" | "generateMemoryText" | "plainText";
interface Engine { id: string; level: Level; has: CallName | null; quiet?: boolean }

function setup(engines: Engine[], more: Partial<HelperModelDeps> = {}) {
  const hdb = openHdb({ dataDir: mkdtempSync(join(tmpdir(), "omb-helper-model-")), appVersion: "9.9.9" });
  opened.push(hdb);
  const calls: Array<{ id: string; model: string | undefined; timeoutMs: number | undefined }> = [];
  const selectables = engines.map(({ id }): SelectableInstance => ({
    instanceId: id, driverKind: `${id}-driver`, snapshot: { state: "available", authenticated: true, billing: "subscription" },
    models: { default: `${id}-model`, options: [{ id: `${id}-model`, label: id }] },
  } as unknown as SelectableInstance));
  const instances = new Map(engines.map(({ id, has, quiet }) => [id, {
    instanceId: id, driverKind: `${id}-driver`,
    ...(has ? { [has]: async (_: string, options?: TextGenerationOptions) => {
      calls.push({ id, model: options?.model, timeoutMs: options?.timeoutMs });
      if (!quiet) options?.onUsage?.({ model: options.model!, input: 7, output: 3 });
      return "{}";
    } } : {}),
  } as unknown as ProviderInstance]));
  const pool = createPoolStore(hdb, Date.now);
  pool.sync(selectables);
  saveLevels(pool, selectables, perLevel((level) => engines.filter((engine) => engine.level === level).map(({ id }) => [id, `${id}-model`] as const)));
  const roles = createRoleStore(hdb, createModelChangeLedger(hdb));
  const deps: HelperModelDeps = {
    world: async () => routerWorld({
      engines: selectables, declared: () => ({ sessionModelSwitch: "unsupported", login: "none" }), context: { refusal: () => undefined },
      pool: pool.list(selectables), runs: [], matchFacts: noMatchFacts, quota: UNKNOWN_HEADROOM, now: Date.now(),
    }),
    roles: () => roles.list({ chiefBotIds: [] }), decisions: createRouteDecisionStore(hdb),
    instance: (id) => instances.get(id), refusal: () => undefined, guard: () => {}, ...more,
  };
  return { deps, calls };
}
const go = async (deps: HelperModelDeps, level: Level = "easy") => {
  const booked: BookedUsage[] = [];
  const model = await helperModel(deps, level);
  await model.call("a prompt of some length", new AbortController().signal, (usage) => booked.push(usage));
  return { model, booked };
};

describe("helperModel", () => {
  it.each(["generateText", "generateMemoryText", "plainText"] as const)("runs on an engine that has only %s", async (has) => {
    const { deps, calls } = setup([{ id: "one", level: "easy", has }]);
    const { model, booked } = await go(deps);
    expect(model).toMatchObject({ instanceId: "one", driverKind: "one-driver", model: "one-model" });
    expect(calls).toEqual([{ id: "one", model: "one-model", timeoutMs: 180_000 }]);
    expect(booked).toEqual([{ model: "one-model", input: 7, output: 3 }]);
  });

  it("follows the level, over engines of several providers", async () => {
    const { deps } = setup([{ id: "small", level: "easy", has: "plainText" }, { id: "large", level: "hard", has: "generateText" }]);
    expect((await go(deps, "easy")).model.instanceId).toBe("small");
    expect((await go(deps, "hard")).model.instanceId).toBe("large");
  });

  it("passes over an engine without such a call, or one the organisation refuses", async () => {
    const engines: Engine[] = [{ id: "bare", level: "easy", has: null }, { id: "barred", level: "easy", has: "generateText" }, { id: "fine", level: "easy", has: "plainText" }];
    const { deps } = setup(engines, { refusal: ({ instanceId }) => (instanceId === "barred" ? "not allowed" : undefined) });
    expect((await go(deps)).model.instanceId).toBe("fine");
  });

  it("says so when nothing can do it", async () => {
    await expect(helperModel(setup([{ id: "bare", level: "easy", has: null }]).deps, "easy")).rejects.toThrow("no model can do it now");
  });

  it("books an estimate when the engine reports nothing, and sends nothing over the budget", async () => {
    const quiet = setup([{ id: "one", level: "easy", has: "plainText", quiet: true }]);
    expect((await go(quiet.deps)).booked[0]).toMatchObject({ estimated: true, output: 1 });
    const spent = setup([{ id: "one", level: "easy", has: "plainText" }], { guard: () => { throw new Error("the budget is used up"); } });
    await expect(go(spent.deps)).rejects.toThrow("budget is used up");
    expect(spent.calls).toEqual([]);
  });
});
