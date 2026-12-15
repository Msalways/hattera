// C14: the "@" files route answers only for a known conversation, only from
// its working folder, and only to the owner (admin scope).
import { mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";

import type { WorkingFilesResponse } from "../../shared/api/working-files.ts";
import { json, readBody } from "../harness/http.ts";
import { requiredScope, type RequestAuth } from "../request-auth.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { dispatchRoutes } from "./table.ts";
import { createWorkingFilesRoutes } from "./working-files.ts";

const scratch: string[] = [];
const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
});
afterAll(async () => {
  for (const dir of scratch) await removeTempDir(dir);
});
const temp = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  scratch.push(dir);
  return dir;
};

async function fixture() {
  const folder = temp("omb-files-route-");
  writeFileSync(join(folder, "plan.md"), "plan");
  const outside = temp("omb-files-route-outside-");
  writeFileSync(join(outside, "secret.txt"), "secret");
  symlinkSync(join(outside, "secret.txt"), join(folder, "secret.txt"));
  const routes = [createWorkingFilesRoutes({
    workingFolder: (threadId) => threadId === "thread" ? folder : threadId === "room" ? null : threadId === "gone" ? join(folder, "missing") : undefined,
  })];
  const auth = { kind: "loopback", scopes: ["admin"] } as unknown as RequestAuth;
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const handled = await dispatchRoutes(routes, { req, res, url, path: url.pathname, method: req.method ?? "GET", auth, json, readBody });
    if (!handled) json(res, 404, { from: "inline routes" });
  });
  servers.push(server);
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const get = async (path: string) => {
    const r = await fetch(base + path);
    return { status: r.status, body: await r.json() as WorkingFilesResponse & { code?: string; error?: string } };
  };
  return { folder, get };
}

describe("the working files route", () => {
  it("is admin scope: it shows paths in the owner's folder", () => {
    expect(requiredScope("GET", "/api/threads/t/files")).toBe("admin");
  });

  it("lists the folder's files, best match first, never a link out of it", async () => {
    const { folder, get } = await fixture();
    const all = await get("/api/threads/thread/files");
    expect(all.status).toBe(200);
    expect(all.body).toEqual({ folder, files: [{ path: "plan.md", absolutePath: join(folder, "plan.md"), size: 4 }], truncated: false });
    expect((await get("/api/threads/thread/files?q=secret")).body.files).toEqual([]);
  });

  it("refuses a query that leaves the folder", async () => {
    const { get } = await fixture();
    for (const q of ["..", "../secret.txt", "a/../../etc", "/etc/passwd", "~/x"]) {
      const answer = await get(`/api/threads/thread/files?q=${encodeURIComponent(q)}`);
      expect(answer.status, q).toBe(400);
      expect(answer.body.code, q).toBe("outside_folder");
    }
  });

  it("says why a conversation has no files to offer", async () => {
    const { folder, get } = await fixture();
    expect((await get("/api/threads/room/files")).body).toEqual({ reason: "no_working_folder", files: [], truncated: false });
    expect((await get("/api/threads/gone/files")).body).toEqual({ folder: join(folder, "missing"), reason: "folder_missing", files: [], truncated: false });
  });

  it("answers 404 for an unknown conversation and refuses a bad limit", async () => {
    const { get } = await fixture();
    expect((await get("/api/threads/nobody/files")).status).toBe(404);
    expect((await get("/api/threads/thread/files?limit=0")).status).toBe(400);
    expect((await get("/api/threads/thread/files?limit=many")).status).toBe(400);
  });

  it("leaves other paths to other routes", async () => {
    const { get } = await fixture();
    expect((await get("/api/threads/thread/files/extra")).body).toEqual({ from: "inline routes" });
  });
});
