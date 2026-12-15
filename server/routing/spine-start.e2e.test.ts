// A3, end to end: features.routingSpine is on but hattera.db is newer than
// this build, so the spine fails to start at boot. The server still serves
// (every turn routes as without the spine); the health route says why with
// the way out, and the config marks the failure so Settings opens Model
// routing in that state. The next restart's start is the retry.
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { HDB_MIGRATIONS } from "../hdb/migrations/index.ts";
import { startSpineHarness, type SpineHarness } from "../testing/spine-harness.ts";

const posixOnly = describe.skipIf(process.platform === "win32");

let h: SpineHarness;
let data = "";

beforeAll(async () => {
  h = await startSpineHarness({
    prefix: "omb-spine-start-",
    // No pool answers while the spine is off.
    seededInstances: 0,
    instances: () => ({}),
    // The spine does not start, so there is no permission check to run.
    enforcementChecks: [],
    prepare: (dir) => {
      data = dir;
      const db = new DatabaseSync(join(dir, "hattera.db"));
      db.exec(`PRAGMA user_version = ${HDB_MIGRATIONS.at(-1)!.number + 1}`);
      db.close();
    },
  });
}, 60_000);

afterAll(async () => {
  await h?.stop();
});

posixOnly("a routing spine that failed to start (A3)", () => {
  it("is reported by the health route and marked in the config; the rest of the server answers", async () => {
    const health = await h.api("GET", "/api/routing/health");
    expect(health.status).toBe(200);
    expect(health.body).toMatchObject({ status: "not_started", failures: 0,
      start: { state: "failed", code: "schema_too_new", file: join(data, "hattera.db"), backupsDir: join(data, "backups"), backupFile: null } });
    expect(health.body.start.reason).toContain("schema version");

    const config = await h.api("GET", "/api/config");
    expect(config.status).toBe(200);
    expect(config.body.features).toMatchObject({ routingSpine: false, routingSpineFailed: true });

    // The spine's own routes stay off; the rest of the app keeps working.
    expect((await h.api("GET", "/api/routing/pool")).status).toBe(409);
    expect((await h.api("GET", "/api/bots?messages=0")).status).toBe(200);
  }, 60_000);
});
