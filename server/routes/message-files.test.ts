// The file route and the Library (UI-18): links open across a bot's own
// conversations, a shared file stays openable as its saved copy, and no copy
// ever widens what a link may read.
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";

import type { LibraryResponse } from "../../shared/api/library.ts";
import { createFileShares, readSavedFileEvents } from "../file-shares.ts";
import { createFileSnapshotStore } from "../file-snapshots.ts";
import { json, readBody } from "../harness/http.ts";
import { messageFileRoots } from "../message-file.ts";
import { requiredScope, type RequestAuth } from "../request-auth.ts";
import type { Message } from "../store.ts";
import { createMessageFileRoutes } from "./message-files.ts";
import { dispatchRoutes } from "./table.ts";

const suite = realpathSync(mkdtempSync(join(tmpdir(), "omb-message-files-route-")));
let root: string;
const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
});
afterAll(() => rmSync(suite, { recursive: true, force: true }));

let n = 0;
beforeEach(() => {
  root = join(suite, `case-${++n}`);
  for (const dir of ["task-workspaces/bot/thread-a", "task-workspaces/bot/thread-b", "task-workspaces/other/thread-x", "workspaces/bot", "attachments", "outside", "events"]) {
    mkdirSync(join(root, dir), { recursive: true });
  }
});

const threadDir = (threadId: string) => join(root, "task-workspaces", "bot", threadId);
const botMessage = (id: string, text: string, extra: Partial<Message> = {}): Message =>
  ({ id, at: Date.now(), role: "bot", kind: "text", text, ...extra }) as Message;

async function serve(messages: Record<string, Message[]>) {
  const rootsFor = (senderId: string, threadId: string) => messageFileRoots({
    senderWorkspace: join(root, "workspaces", senderId),
    attachments: join(root, "attachments"),
    pinnedCwd: join(root, "task-workspaces", senderId, threadId),
    threadFolders: join(root, "task-workspaces", senderId),
  });
  const snapshots = createFileSnapshotStore({ dir: join(root, "file-snapshots") });
  const shares = createFileShares({ snapshots, rootsFor, warn: () => {} });
  const routes = [createMessageFileRoutes({
    conversation: (threadId) => (threadId in messages ? { directBotId: "bot" } : null),
    messages: (threadId) => messages[threadId] ?? [],
    rootsFor,
    attachmentsDir: join(root, "attachments"),
    shares,
    savedFileEvents: (threadId) => readSavedFileEvents(join(root, "events"), threadId),
  })];
  const auth = { kind: "loopback", scopes: ["admin", "client"] } as unknown as RequestAuth;
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const handled = await dispatchRoutes(routes, { req, res, url, path: url.pathname, method: req.method ?? "GET", auth, json, readBody });
    if (!handled) json(res, 404, { from: "inline routes" });
  });
  servers.push(server);
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const open = (threadId: string, messageId: string, path: string, extra: Record<string, unknown> = {}) =>
    fetch(`${base}/api/threads/${threadId}/messages/${messageId}/file`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path, ...extra }),
    });
  const openEntry = (threadId: string, id: string, extra: Record<string, unknown> = {}) =>
    fetch(`${base}/api/threads/${threadId}/library/${id}/file`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(extra),
    });
  const library = async (threadId: string) => (await (await fetch(`${base}/api/threads/${threadId}/library`)).json()) as LibraryResponse;
  return { shares, snapshots, open, openEntry, library };
}

describe("files a conversation shared", () => {
  it("client sessions reach the Library as they reach the file route", () => {
    expect(requiredScope("GET", "/api/threads/t/library")).toBe("client");
    expect(requiredScope("POST", "/api/threads/t/library/abc/file")).toBe("client");
    expect(requiredScope("POST", "/api/threads/t/messages/m/file")).toBe("client");
  });

  it("opens a file linked in thread A from thread B of the same bot", async () => {
    const plan = join(threadDir("thread-a"), "plan.md");
    writeFileSync(plan, "# Plan");
    const { open } = await serve({
      "thread-a": [],
      "thread-b": [botMessage("m-b", `Here: [plan](${plan})`)],
    });
    const response = await open("thread-b", "m-b", plan);
    expect(response.status).toBe(200);
    expect(response.headers.get("x-hattera-file-source")).toBe("current");
    expect(await response.text()).toBe("# Plan");
  });

  it("still opens a deleted file as its saved copy, and says so", async () => {
    const report = join(threadDir("thread-a"), "report.md");
    writeFileSync(report, "# Report v1");
    const message = botMessage("m-a", `Done: [report](${report})`);
    const { open, shares } = await serve({ "thread-a": [message] });
    await shares.captureMessageLinks("thread-a", "bot", message);
    rmSync(report);
    const response = await open("thread-a", "m-a", report);
    expect(response.status).toBe(200);
    expect(response.headers.get("x-hattera-file-source")).toBe("saved");
    expect(Number(response.headers.get("x-hattera-file-saved-at"))).toBeGreaterThan(0);
    expect(response.headers.get("x-hattera-file-current")).toBeNull();
    expect(await response.text()).toBe("# Report v1");
  });

  it("shows the copy the reply shared when the file changed since, and the current file on request", async () => {
    const notes = join(threadDir("thread-a"), "notes.txt");
    writeFileSync(notes, "as shared");
    const message = botMessage("m-a", `[notes](${notes})`);
    const { open, shares } = await serve({ "thread-a": [message] });
    await shares.captureMessageLinks("thread-a", "bot", message);
    writeFileSync(notes, "edited later");
    utimesSync(notes, new Date(), new Date(Date.now() + 10_000));
    const saved = await open("thread-a", "m-a", notes);
    expect(saved.headers.get("x-hattera-file-source")).toBe("saved");
    expect(saved.headers.get("x-hattera-file-current")).toBe("1");
    expect(await saved.text()).toBe("as shared");
    const current = await open("thread-a", "m-a", notes, { version: "current" });
    expect(current.headers.get("x-hattera-file-source")).toBe("current");
    expect(await current.text()).toBe("edited later");
  });

  it("answers a plain code for a missing file with no copy", async () => {
    const gone = join(threadDir("thread-a"), "gone.md");
    const { open } = await serve({ "thread-a": [botMessage("m-a", `[gone](${gone})`)] });
    const response = await open("thread-a", "m-a", gone);
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ code: "missing" });
  });

  it("never lets a peer's message open the owner's files, copy or not", async () => {
    const report = join(threadDir("thread-a"), "report.md");
    writeFileSync(report, "owner only");
    const own = botMessage("m-own", `[report](${report})`);
    const peer = botMessage("m-peer", `[report](${report})`, { shared: { remote: true } } as Partial<Message>);
    const { open, shares, snapshots, openEntry } = await serve({ "thread-a": [own, peer], "thread-b": [] });
    await shares.captureMessageLinks("thread-a", "bot", own);
    const response = await open("thread-a", "m-peer", report);
    expect(response.status).toBe(403);
    // A copy's id answers only in its own thread.
    const [record] = snapshots.forThread("thread-a");
    expect((await openEntry("thread-b", record!.id)).status).toBe(404);
  });

  it("does not let a bot read outside its roots through a copy", async () => {
    const secret = join(root, "outside", "secret.txt");
    writeFileSync(secret, "host secret");
    symlinkSync(secret, join(threadDir("thread-a"), "innocent.txt"));
    const otherBot = join(root, "task-workspaces", "other", "thread-x", "theirs.txt");
    writeFileSync(otherBot, "another bot's file");
    const message = botMessage("m-a", `[a](${secret}) [b](${join(threadDir("thread-a"), "innocent.txt")}) [c](${otherBot})`);
    const { open, shares, snapshots, library, openEntry } = await serve({ "thread-a": [message] });
    await shares.captureMessageLinks("thread-a", "bot", message);
    await shares.captureSavedFile("thread-a", "bot", { id: "step-1", path: secret });
    expect(snapshots.forThread("thread-a")).toEqual([]);
    for (const path of [secret, join(threadDir("thread-a"), "innocent.txt"), otherBot]) {
      const response = await open("thread-a", "m-a", path);
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: "outside_workspace" });
    }
    const { files } = await library("thread-a");
    expect(files.every((file) => file.snapshot === undefined)).toBe(true);
    expect((await openEntry("thread-a", "not-a-copy")).status).toBe(404);
  });

  it("lists the thread's saved files after a reload, and opens them by their copy", async () => {
    const chart = join(threadDir("thread-a"), "chart.csv");
    writeFileSync(chart, "a,b\n1,2\n");
    const at = new Date().toISOString();
    const line = (event: Record<string, unknown>) => appendFileSync(join(root, "events", "thread-a.ndjson"), `${JSON.stringify({ eventId: `e-${Math.random()}`, provider: "claudeAgent", threadId: "thread-a", createdAt: at, ...event })}\n`);
    line({ type: "item.started", itemType: "tool", itemId: "step-1", tool: { type: "file_saved", path: chart, lines: 2 } });
    line({ type: "item.completed", itemType: "tool", itemId: "step-1", ok: true });
    line({ type: "item.started", itemType: "tool", itemId: "step-2", tool: { type: "file_saved", path: join(threadDir("thread-a"), "failed.txt"), lines: 1 } });
    line({ type: "item.completed", itemType: "tool", itemId: "step-2", ok: false });
    const first = await serve({ "thread-a": [] });
    await first.shares.captureSavedFile("thread-a", "bot", { id: "step-1", path: chart });

    // A new server over the same data: nothing held in memory.
    const reloaded = await serve({ "thread-a": [] });
    const { files } = await reloaded.library("thread-a");
    expect(files).toHaveLength(1);
    expect(files[0]).toMatchObject({ key: chart, path: chart, name: "chart.csv", saved: true, snapshot: { evicted: false } });
    rmSync(chart);
    const response = await reloaded.openEntry("thread-a", files[0]!.snapshot!.id);
    expect(response.status).toBe(200);
    expect(response.headers.get("x-hattera-file-source")).toBe("saved");
    expect(await response.text()).toBe("a,b\n1,2\n");
  });

  it("puts a file saved and later linked on one entry, matched by its absolute path", async () => {
    const doc = join(threadDir("thread-a"), "doc.md");
    writeFileSync(doc, "# Doc");
    const message = botMessage("m-a", "[doc](./doc.md)");
    const { shares, library } = await serve({ "thread-a": [message] });
    await shares.captureSavedFile("thread-a", "bot", { id: "step-1", path: doc });
    await shares.captureMessageLinks("thread-a", "bot", message);
    const { files } = await library("thread-a");
    expect(files).toHaveLength(1);
    expect(files[0]).toMatchObject({ path: doc, saved: true, link: { messageId: "m-a", href: "./doc.md" } });
  });
});
