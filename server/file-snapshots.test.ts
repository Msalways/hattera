import { mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";

import { createFileSnapshotStore } from "./file-snapshots.ts";
import { openMessageFile } from "./message-file.ts";

const suite = mkdtempSync(join(tmpdir(), "omb-file-snapshots-"));
const work = join(suite, "work");
const data = join(suite, "data");

beforeEach(() => {
  rmSync(work, { recursive: true, force: true });
  rmSync(data, { recursive: true, force: true });
  mkdirSync(work, { recursive: true });
});
afterAll(() => rmSync(suite, { recursive: true, force: true }));

async function capture(store: ReturnType<typeof createFileSnapshotStore>, name: string, extra: Partial<Parameters<typeof store.capture>[0]> = {}) {
  const file = await openMessageFile(join(work, name), [work]);
  try {
    return await store.capture({ threadId: "thread-a", botId: "bot", source: "link", messageId: "m1", href: name, path: join(work, name), file, ...extra });
  } finally {
    await file.handle.close();
  }
}

describe("file snapshot store", () => {
  it("keeps a copy that still opens after the live file is deleted", async () => {
    const store = createFileSnapshotStore({ dir: data });
    writeFileSync(join(work, "report.md"), "# Report\n");
    const record = await capture(store, "report.md");
    expect(record).toMatchObject({ threadId: "thread-a", source: "link", messageId: "m1", name: "report.md", bytes: 9 });
    rmSync(join(work, "report.md"));
    const handle = await store.open(record!);
    expect((await handle!.readFile()).toString()).toBe("# Report\n");
    await handle!.close();
  });

  it("records one copy per share and reuses it while the file is unchanged", async () => {
    const store = createFileSnapshotStore({ dir: data });
    writeFileSync(join(work, "a.txt"), "one");
    const first = await capture(store, "a.txt");
    const again = await capture(store, "a.txt");
    expect(again!.id).toBe(first!.id);
    writeFileSync(join(work, "a.txt"), "two!");
    utimesSync(join(work, "a.txt"), new Date(), new Date(Date.now() + 5_000));
    const changed = await capture(store, "a.txt");
    expect(changed!.id).not.toBe(first!.id);
    expect(store.forThread("thread-a")).toHaveLength(2);
  });

  it("does not keep a file over the per-file limit", async () => {
    const store = createFileSnapshotStore({ dir: data, maxFileBytes: 4 });
    writeFileSync(join(work, "big.txt"), "12345");
    expect(await capture(store, "big.txt")).toBeNull();
    expect(store.forThread("thread-a")).toEqual([]);
  });

  it("evicts the least recently saved copies first and marks their records", async () => {
    let clock = 1_000;
    const store = createFileSnapshotStore({ dir: data, maxTotalBytes: 10, now: () => clock++ });
    writeFileSync(join(work, "old.txt"), "aaaaaa");
    writeFileSync(join(work, "new.txt"), "bbbbbb");
    const old = await capture(store, "old.txt", { messageId: "m-old" });
    const fresh = await capture(store, "new.txt", { messageId: "m-new" });
    const records = store.forThread("thread-a");
    expect(records.find((record) => record.id === old!.id)?.evictedAt).toBeTypeOf("number");
    expect(records.find((record) => record.id === fresh!.id)?.evictedAt).toBeUndefined();
    expect(await store.open(records.find((record) => record.id === old!.id)!)).toBeNull();
    expect(readdirSync(join(data, "blobs")).filter((name) => !name.startsWith("."))).toEqual([fresh!.sha256]);
  });

  it("drops a deleted thread's records and the copies only it named", async () => {
    const store = createFileSnapshotStore({ dir: data });
    writeFileSync(join(work, "a.txt"), "kept by b");
    writeFileSync(join(work, "only-a.txt"), "only a");
    await capture(store, "a.txt");
    await capture(store, "only-a.txt");
    await capture(store, "a.txt", { threadId: "thread-b", messageId: "m2" });
    await store.dropThread("thread-a");
    expect(store.forThread("thread-a")).toEqual([]);
    expect(readdirSync(join(data, "blobs"))).toHaveLength(1);
    await store.prune((threadId) => threadId !== "thread-b");
    expect(store.forThread("thread-b")).toEqual([]);
    expect(readdirSync(join(data, "blobs"))).toHaveLength(0);
  });

  it("finds records only by the id it minted, inside that thread", async () => {
    const store = createFileSnapshotStore({ dir: data });
    writeFileSync(join(work, "a.txt"), "x");
    const record = await capture(store, "a.txt");
    expect(store.find("thread-a", record!.id)?.id).toBe(record!.id);
    expect(store.find("thread-b", record!.id)).toBeUndefined();
    expect(store.find("thread-a", "../thread-a")).toBeUndefined();
    expect(store.forThread("../escape")).toEqual([]);
  });
});
