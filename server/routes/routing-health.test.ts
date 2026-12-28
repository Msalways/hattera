// GET /api/routing/health (phase 1 follow-up "spine store errors fall back
// quietly"): the owner reads the spine's health through the route table,
// over the real spine with a table of hattera.db hidden to fail its hooks,
// and (A3) a spine whose start is made to fail: an unwritable data folder, a
// migration that throws, a database newer than this build.
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";

import { json, readBody } from "../harness/http.ts";
import type { RequestAuth } from "../request-auth.ts";
import { requiredScope } from "../request-auth.ts";
import { openHdb } from "../hdb/open.ts";
import { HDB_MIGRATIONS } from "../hdb/migrations/index.ts";
import { spineHealthIfOn } from "../routing/spine-health.ts";
import { noteRunTokens } from "../routing/spine.ts";
import { startRoutingSpine, stopRoutingSpine } from "../testing/spine-with-store.ts";
import type { SpineHealthResponse } from "../../shared/routing.ts";
import { createRoutingHealthRoutes } from "./routing-health.ts";
import { dispatchRoutes } from "./table.ts";

const servers: Server[] = [];
afterEach(async () => {
  stopRoutingSpine();
  vi.restoreAllMocks();
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
});

async function serve(auth: RequestAuth = { kind: "loopback", scopes: ["admin"] } as RequestAuth): Promise<string> {
  const routes = [createRoutingHealthRoutes({
    health: spineHealthIfOn,
    fromBot: (req) => req.headers.authorization === "Bearer bot-capability",
  })];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    try {
      const handled = await dispatchRoutes(routes, { req, res, url, path: url.pathname, method: req.method ?? "GET", auth, json, readBody });
      if (!handled) json(res, 404, { from: "inline routes" });
    } catch (error) {
      json(res, 500, { error: String(error) });
    }
  });
  servers.push(server);
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const get = async (base: string, headers: Record<string, string> = {}) => {
  const res = await fetch(`${base}/api/routing/health`, { headers });
  return { status: res.status, body: await res.json() as SpineHealthResponse & { error?: string } };
};

describe("GET /api/routing/health", () => {
  it("is admin-scoped at the auth gate", () => {
    expect(requiredScope("GET", "/api/routing/health")).toBe("admin");
  });

  it("says ok, then failing with the last failure, then recovered once the operation works again", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const spine = startRoutingSpine({ dataDir: mkdtempSync(join(tmpdir(), "omb-health-route-")), appVersion: "9.9.9" });
    const base = await serve();
    expect((await get(base)).body).toMatchObject({ status: "ok", start: { state: "started" }, failures: 0, lastMessage: null, failingOperations: [] });

    spine.hdb.db.exec("ALTER TABLE runs RENAME TO runs_hidden");
    noteRunTokens("thread-1", "bot-1", 10, 2);
    noteRunTokens("thread-1", "bot-1", 10, 2);
    const failing = (await get(base)).body;
    expect(failing).toMatchObject({ status: "failing", failures: 2, lastOperation: "run-tokens", lastKind: "may", failingOperations: ["run-tokens"], recoveredAt: null });
    expect(failing.lastMessage).toContain("could not count the tokens of thread thread-1");
    expect(failing.lastMessage).toContain("runs");
    expect(failing.firstFailureAt).toBeLessThanOrEqual(failing.lastFailureAt!);

    spine.hdb.db.exec("ALTER TABLE runs_hidden RENAME TO runs");
    noteRunTokens("thread-1", "bot-1", 10, 2);
    const recovered = (await get(base)).body;
    expect(recovered).toMatchObject({ status: "recovered", failures: 2, failingOperations: [], lastOperation: "run-tokens" });
    expect(recovered.recoveredAt).toBeGreaterThanOrEqual(recovered.lastFailureAt!);
  });

  it("is the owner's: a bot's turn capability and a session without the admin scope are refused with 403", async () => {
    startRoutingSpine({ dataDir: mkdtempSync(join(tmpdir(), "omb-health-route-")), appVersion: "9.9.9" });
    const owner = await serve();
    expect((await get(owner, { authorization: "Bearer bot-capability" })).status).toBe(403);
    const client = await serve({ kind: "session", scopes: ["client"] } as unknown as RequestAuth);
    expect((await get(client)).status).toBe(403);
  });

  it("answers 409 while the spine is off in config, and passes other paths and methods on", async () => {
    const base = await serve();
    const off = await get(base);
    expect(off.status).toBe(409);
    expect(off.body).toMatchObject({ start: { state: "off" } });
    expect((await fetch(`${base}/api/routing/health`, { method: "POST" })).status).toBe(404);
    expect((await fetch(`${base}/api/routing/health/extra`)).status).toBe(404);
  });

  // A3: on in config but failed to start. The start's error is still thrown
  // to the boot hook (the spine stays off, no partial spine); the route says
  // why with 200 and status "not_started".
  describe("a spine that failed to start", () => {
    const failedStart = async (dataDir: string) => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      expect(() => startRoutingSpine({ dataDir, appVersion: "9.9.9" })).toThrow();
      const answer = await get(await serve());
      expect(answer.status).toBe(200);
      return answer.body;
    };

    it("reports an unwritable data folder with the reason and no backup", async () => {
      const blocker = join(mkdtempSync(join(tmpdir(), "omb-health-start-")), "not-a-folder");
      writeFileSync(blocker, "");
      const dataDir = join(blocker, "data");
      const health = await failedStart(dataDir);
      expect(health).toMatchObject({ status: "not_started", failures: 0, failingOperations: [],
        start: { state: "failed", code: null, file: join(dataDir, "hattera.db"), backupsDir: join(dataDir, "backups"), backupFile: null } });
      expect(health.start.state === "failed" && health.start.reason).toMatch(/ENOTDIR|not a directory/);
    });

    it("reports a migration that throws with the copy taken before migrating", async () => {
      const dataDir = mkdtempSync(join(tmpdir(), "omb-health-start-"));
      // The database as an older build left it, then a column the vendor
      // source migration adds already there, so that migration throws.
      const failing = HDB_MIGRATIONS.findIndex((migration) => migration.name === "0015_pool_vendor_source");
      openHdb({ dataDir, appVersion: "9.9.8", migrations: HDB_MIGRATIONS.slice(0, failing) }).close();
      const db = new DatabaseSync(join(dataDir, "hattera.db"));
      db.exec("ALTER TABLE pool_entries ADD COLUMN vendor_source TEXT");
      db.close();
      const health = await failedStart(dataDir);
      expect(health).toMatchObject({ status: "not_started", start: { state: "failed", code: "migration_failed" } });
      if (health.start.state !== "failed") throw new Error("not failed");
      expect(health.start.backupFile!.startsWith(join(dataDir, "backups"))).toBe(true);
      expect(existsSync(health.start.backupFile!)).toBe(true);
      expect(health.start.reason).toContain(HDB_MIGRATIONS[failing]!.name);
      expect(health.start.reason).toContain(health.start.backupFile!);
    });

    it("reports a database newer than this build, and a later healthy start clears it", async () => {
      const dataDir = mkdtempSync(join(tmpdir(), "omb-health-start-"));
      const db = new DatabaseSync(join(dataDir, "hattera.db"));
      db.exec(`PRAGMA user_version = ${HDB_MIGRATIONS.at(-1)!.number + 1}`);
      db.close();
      const health = await failedStart(dataDir);
      expect(health).toMatchObject({ status: "not_started", start: { state: "failed", code: "schema_too_new", backupFile: null } });

      // The restart's retry: a start that works reports started, nothing else.
      startRoutingSpine({ dataDir: mkdtempSync(join(tmpdir(), "omb-health-start-")), appVersion: "9.9.9" });
      expect((await get(await serve())).body).toMatchObject({ status: "ok", start: { state: "started" }, failures: 0 });
    });
  });
});
