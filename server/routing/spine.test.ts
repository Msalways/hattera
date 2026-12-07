// The routingSpine setting and the spine's boot and shutdown hooks.
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { parseStoredConfig, routingSpineEnabled, type AppConfig } from "../config.ts";
import { currentRoutingSpine, startRoutingSpine, stopRoutingSpine } from "./spine.ts";

afterEach(() => stopRoutingSpine());

describe("routingSpine setting", () => {
  it("is off by default and on only with features.routingSpine true", () => {
    expect(routingSpineEnabled({} as AppConfig)).toBe(false);
    expect(routingSpineEnabled({ features: {} } as AppConfig)).toBe(false);
    expect(routingSpineEnabled({ features: { routingSpine: false } } as AppConfig)).toBe(false);
    expect(routingSpineEnabled({ features: { routingSpine: true } } as AppConfig)).toBe(true);
  });

  it("survives a stored config round trip", () => {
    const stored = parseStoredConfig({ features: { routingSpine: true } });
    expect(stored).toEqual({ features: { routingSpine: true } });
    expect(routingSpineEnabled(stored)).toBe(true);
  });
});

describe("routing spine lifecycle", () => {
  it("opens hattera.db in the data folder on start and closes the boot cleanly on stop", () => {
    const dataDir = mkdtempSync(join(tmpdir(), "omb-spine-"));
    expect(currentRoutingSpine()).toBeNull();
    const spine = startRoutingSpine({ dataDir, appVersion: "1.2.3" });
    expect(currentRoutingSpine()).toBe(spine);
    expect(existsSync(join(dataDir, "hattera.db"))).toBe(true);
    const { db, bootId } = spine.hdb;
    expect(db.prepare("SELECT clean_exit FROM boots WHERE id = ?").get(bootId)).toEqual({ clean_exit: 0 });
    stopRoutingSpine();
    expect(currentRoutingSpine()).toBeNull();
    const again = startRoutingSpine({ dataDir, appVersion: "1.2.3" });
    expect(again.hdb.db.prepare("SELECT clean_exit FROM boots WHERE id = ?").get(bootId)).toEqual({ clean_exit: 1 });
  });

  it("runs the boot pass on start: runs left running by an earlier boot are interrupted", () => {
    const dataDir = mkdtempSync(join(tmpdir(), "omb-spine-"));
    const first = startRoutingSpine({ dataDir, appVersion: "1.2.3" });
    const run = first.runs.create({ kind: "delegation", requested: { instanceId: "instance-a", model: "model-a" }, selectionSource: "lead", botId: "bot-1" });
    first.runs.transition(run.id, "running");
    stopRoutingSpine();
    const second = startRoutingSpine({ dataDir, appVersion: "1.2.3" });
    expect(second.runs.get(run.id)?.status).toBe("interrupted");
  });

  it("refuses a second start while one is running", () => {
    const dataDir = mkdtempSync(join(tmpdir(), "omb-spine-"));
    startRoutingSpine({ dataDir, appVersion: "1.2.3" });
    expect(() => startRoutingSpine({ dataDir, appVersion: "1.2.3" })).toThrow(/already started/);
  });
});
