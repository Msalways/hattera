// The Changes tab's routes (SV-04) over a real shadow repo: a fixture turn's
// edit with its diff, Undo and Redo that restore and that refuse, and the
// retention that lets old turns go.
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";

import type { ChangesResponse, ChangesStatResponse, FileDiffResponse } from "../../shared/api/changes.ts";
import * as checkpoints from "../checkpoints.ts";
import { json, readBody } from "../harness/http.ts";
import { requiredScope, type RequestAuth } from "../request-auth.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { createTurnChanges, turnKey, type KeptTurn } from "../turn-changes.ts";
import { changesStat, createTurnChangesRoutes } from "./turn-changes.ts";
import { dispatchRoutes } from "./table.ts";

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
let seq = 0;

async function fixture(keep?: number) {
  const cwd = temp("omb-changes-ws-");
  const bot = `changes-bot-${++seq}`;
  const turns = createTurnChanges({ dir: temp("omb-changes-data-"), dropTurn: checkpoints.dropTurn, ...(keep ? { keep } : {}) });
  const undone: string[][] = [];
  const redone: string[][] = [];
  const routes = [createTurnChangesRoutes({
    folderStatus: (threadId) => threadId === "thread" ? { tracked: true, folder: cwd } : threadId === "private" ? { tracked: false, reason: "no_project_folder" } : null,
    turns,
    diff: (turn, path) => checkpoints.turnFileDiff(turn.botId, turn.cwd, turn, path),
    check: (turn, paths, direction) => checkpoints.checkTurnFiles(turn.botId, turn.cwd, turn, paths, direction),
    restore: (turn, path, direction) => checkpoints.restoreTurnFile(turn.botId, turn.cwd, turn, path, direction),
    logUndo: (_threadId, _turn, paths, direction) => (direction === "undo" ? undone : redone).push([...paths]),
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
  /** One settled turn, recorded as the digest does. */
  const runTurn = async (turnId: string, edit: () => void, at = Date.now()) => {
    const before = await checkpoints.snapshot(bot, cwd, `turn ${turnId}`, undefined, { pin: turnId });
    edit();
    const kept = await checkpoints.captureTurn(bot, cwd, before!, turnKey("thread", turnId));
    await checkpoints.release(bot, cwd, turnId);
    const turn: KeptTurn = { turnId, botId: bot, cwd, before: kept!.before, after: kept!.after, at, files: kept!.files };
    await turns.record("thread", turn);
    return turn;
  };
  const get = async <T>(path: string) => { const r = await fetch(base + path); return { status: r.status, body: await r.json() as T }; };
  const post = (action: "undo" | "redo") => async (turnId: string, body: unknown = {}) => {
    const r = await fetch(`${base}/api/threads/thread/changes/${turnId}/${action}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: r.status, body: await r.json() as Record<string, unknown> };
  };
  const undoneIn = async (turnId: string) => (await get<ChangesResponse>("/api/threads/thread/changes")).body.turns.find((turn) => turn.turnId === turnId)?.undone;
  return { cwd, bot, turns, runTurn, get, undo: post("undo"), redo: post("redo"), undoneIn, undone, redone };
}

describe("Changes routes", () => {
  it("are admin scope: a diff shows contents and Undo writes files", () => {
    expect(requiredScope("GET", "/api/threads/t/changes")).toBe("admin");
    expect(requiredScope("GET", "/api/threads/t/changes/turn/diff")).toBe("admin");
    expect(requiredScope("POST", "/api/threads/t/changes/turn/undo")).toBe("admin");
    expect(requiredScope("POST", "/api/threads/t/changes/turn/redo")).toBe("admin");
    // the phone's stat too: a guest's or a peer's client session is refused
    expect(requiredScope("GET", "/api/threads/t/changes/stat")).toBe("admin");
  });

  it("add up a stat with no paths: a file in two turns counts once (UI-08)", () => {
    const file = (path: string, added: number, removed: number) => ({ path, status: "changed" as const, added, removed, binary: false });
    expect(changesStat([{ files: [file("a.ts", 2, 1), file("b.ts", 1, 0)] }, { files: [] }, { files: [file("a.ts", 3, 3)] }]))
      .toEqual({ turns: 2, files: 2, added: 6, removed: 4 });
    expect(changesStat([])).toEqual({ turns: 0, files: 0, added: 0, removed: 0 });
  });

  it("answer the stat over a fixture turn, and say why a thread has none", async () => {
    const f = await fixture();
    writeFileSync(join(f.cwd, "app.ts"), "one\ntwo\n");
    await f.runTurn("turn-1", () => writeFileSync(join(f.cwd, "app.ts"), "one\nTWO\nthree\n"));
    const stat = await f.get<ChangesStatResponse>("/api/threads/thread/changes/stat");
    expect(stat).toEqual({ status: 200, body: { tracked: true, turns: 1, files: 1, added: 2, removed: 1 } });
    expect(JSON.stringify(stat.body)).not.toContain("app.ts");
    expect((await f.get<ChangesStatResponse>("/api/threads/private/changes/stat")).body)
      .toEqual({ tracked: false, reason: "no_project_folder", turns: 0, files: 0, added: 0, removed: 0 });
    expect((await f.get("/api/threads/nobody/changes/stat")).status).toBe(404);
  });

  it("show a fixture turn's edit with the right diff", async () => {
    const f = await fixture();
    writeFileSync(join(f.cwd, "app.ts"), "export const a = 1;\nexport const b = 2;\n");
    await f.runTurn("turn-1", () => writeFileSync(join(f.cwd, "app.ts"), "export const a = 1;\nexport const b = 20;\n"));
    const list = await f.get<ChangesResponse>("/api/threads/thread/changes");
    expect(list.body).toMatchObject({ tracked: true, folder: f.cwd, turns: [{ turnId: "turn-1", files: [{ path: "app.ts", status: "changed", added: 1, removed: 1, binary: false, undoable: true }], undone: [] }] });
    const diff = await f.get<FileDiffResponse>("/api/threads/thread/changes/turn-1/diff?path=app.ts");
    expect(diff.status).toBe(200);
    expect(diff.body.diff).toContain("-export const b = 2;\n+export const b = 20;");
    expect((await f.get("/api/threads/thread/changes/turn-1/diff?path=other.ts")).status).toBe(404);
  });

  it("say why a thread without a project folder has no changes", async () => {
    const f = await fixture();
    expect((await f.get<ChangesResponse>("/api/threads/private/changes")).body).toEqual({ tracked: false, reason: "no_project_folder", turns: [] });
    expect((await f.get("/api/threads/nobody/changes")).status).toBe(404);
  });

  it("undo restores one file, and the whole turn, and log it", async () => {
    const f = await fixture();
    writeFileSync(join(f.cwd, "a.txt"), "a1\n");
    writeFileSync(join(f.cwd, "b.txt"), "b1\n");
    await f.runTurn("turn-1", () => {
      writeFileSync(join(f.cwd, "a.txt"), "a2\n");
      writeFileSync(join(f.cwd, "b.txt"), "b2\n");
      writeFileSync(join(f.cwd, "c.txt"), "new\n");
    });
    expect(await f.undo("turn-1", { path: "a.txt" })).toEqual({ status: 200, body: { restored: ["a.txt"] } });
    expect(readFileSync(join(f.cwd, "a.txt"), "utf8")).toBe("a1\n");
    expect(await f.undoneIn("turn-1")).toEqual(["a.txt"]);
    // Undo all takes the files still kept; a.txt is already undone.
    expect(await f.undo("turn-1")).toEqual({ status: 200, body: { restored: ["b.txt", "c.txt"] } });
    expect(readFileSync(join(f.cwd, "b.txt"), "utf8")).toBe("b1\n");
    expect(existsSync(join(f.cwd, "c.txt"))).toBe(false);
    expect(await f.undoneIn("turn-1")).toEqual(["a.txt", "b.txt", "c.txt"]);
    expect(f.undone).toEqual([["a.txt"], ["b.txt", "c.txt"]]);
    // Nothing left to undo: an empty answer, no log line.
    expect(await f.undo("turn-1")).toEqual({ status: 200, body: { restored: [] } });
    expect(f.undone).toHaveLength(2);
  });

  it("redo puts back one file, and the rest of the turn, and log it", async () => {
    const f = await fixture();
    writeFileSync(join(f.cwd, "a.txt"), "a1\n");
    writeFileSync(join(f.cwd, "b.txt"), "b1\n");
    await f.runTurn("turn-1", () => {
      writeFileSync(join(f.cwd, "a.txt"), "a2\n");
      writeFileSync(join(f.cwd, "b.txt"), "b2\n");
      writeFileSync(join(f.cwd, "c.txt"), "new\n");
    });
    expect((await f.undo("turn-1")).status).toBe(200);
    expect(await f.redo("turn-1", { path: "a.txt" })).toEqual({ status: 200, body: { restored: ["a.txt"] } });
    expect(readFileSync(join(f.cwd, "a.txt"), "utf8")).toBe("a2\n");
    expect(await f.undoneIn("turn-1")).toEqual(["b.txt", "c.txt"]);
    // Redo all takes the files still undone.
    expect(await f.redo("turn-1")).toEqual({ status: 200, body: { restored: ["b.txt", "c.txt"] } });
    expect(readFileSync(join(f.cwd, "b.txt"), "utf8")).toBe("b2\n");
    expect(readFileSync(join(f.cwd, "c.txt"), "utf8")).toBe("new\n");
    expect(await f.undoneIn("turn-1")).toEqual([]);
    expect(f.redone).toEqual([["a.txt"], ["b.txt", "c.txt"]]);
    // Undo, Undo all and Redo all in a row land on the same files each time.
    expect((await f.undo("turn-1", { path: "b.txt" })).status).toBe(200);
    expect((await f.undo("turn-1")).body).toEqual({ restored: ["a.txt", "c.txt"] });
    expect([readFileSync(join(f.cwd, "a.txt"), "utf8"), readFileSync(join(f.cwd, "b.txt"), "utf8"), existsSync(join(f.cwd, "c.txt"))]).toEqual(["a1\n", "b1\n", false]);
    expect((await f.redo("turn-1")).body).toEqual({ restored: ["a.txt", "b.txt", "c.txt"] });
    expect([readFileSync(join(f.cwd, "a.txt"), "utf8"), readFileSync(join(f.cwd, "b.txt"), "utf8"), readFileSync(join(f.cwd, "c.txt"), "utf8")]).toEqual(["a2\n", "b2\n", "new\n"]);
  });

  it("redo refuses a file changed after the undo, and touches nothing", async () => {
    const f = await fixture();
    writeFileSync(join(f.cwd, "a.txt"), "before\n");
    writeFileSync(join(f.cwd, "b.txt"), "before\n");
    await f.runTurn("turn-1", () => {
      writeFileSync(join(f.cwd, "a.txt"), "turn\n");
      writeFileSync(join(f.cwd, "b.txt"), "turn\n");
    });
    expect((await f.undo("turn-1")).status).toBe(200);
    writeFileSync(join(f.cwd, "b.txt"), "person\n");
    expect(await f.redo("turn-1")).toMatchObject({ status: 409, body: { code: "changed_since", changed: ["b.txt"] } });
    expect(readFileSync(join(f.cwd, "a.txt"), "utf8")).toBe("before\n");
    expect(readFileSync(join(f.cwd, "b.txt"), "utf8")).toBe("person\n");
    expect(await f.undoneIn("turn-1")).toEqual(["a.txt", "b.txt"]);
    expect(f.redone).toEqual([]);
  });

  it("undo refuses a file changed after the turn, and touches nothing", async () => {
    const f = await fixture();
    writeFileSync(join(f.cwd, "a.txt"), "before\n");
    writeFileSync(join(f.cwd, "b.txt"), "before\n");
    await f.runTurn("turn-1", () => {
      writeFileSync(join(f.cwd, "a.txt"), "turn\n");
      writeFileSync(join(f.cwd, "b.txt"), "turn\n");
    });
    writeFileSync(join(f.cwd, "b.txt"), "person\n");
    expect((await f.undo("turn-1", { path: "b.txt" })).status).toBe(409);
    const whole = await f.undo("turn-1");
    expect(whole).toMatchObject({ status: 409, body: { changed: ["b.txt"] } });
    expect(readFileSync(join(f.cwd, "a.txt"), "utf8")).toBe("turn\n");
    expect(readFileSync(join(f.cwd, "b.txt"), "utf8")).toBe("person\n");
    expect(f.undone).toEqual([]);
    expect((await f.undo("turn-1", { path: "../outside" })).status).toBe(404);
  });

  it("keep the newest turns and let older ones go, with their diff", async () => {
    const f = await fixture(2);
    writeFileSync(join(f.cwd, "a.txt"), "0\n");
    for (let turn = 1; turn <= 3; turn += 1) await f.runTurn(`turn-${turn}`, () => writeFileSync(join(f.cwd, "a.txt"), `${turn}\n`), turn);
    await f.runTurn("turn-quiet", () => {}, 4);
    const list = await f.get<ChangesResponse>("/api/threads/thread/changes");
    expect(list.body.turns.map((turn) => turn.turnId)).toEqual(["turn-3", "turn-2"]);
    expect(await f.get("/api/threads/thread/changes/turn-1/diff?path=a.txt")).toMatchObject({ status: 404, body: { code: "turn_gone" } });
  });
});
