// K-18: the embedder client against a real child process running the fake
// embedder (fake-process.ts): the protocol, the token cap, idle unload,
// restart after a crash, `degraded` after three, `unavailable`, the child's
// environment, and the server's event loop staying free while it embeds.
// No model and no runtime are involved.
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import { batchesOf, createEmbedderClient, embedderEnv, forkEmbedder, type EmbedderChild, type EmbedderClient, type EmbedderClientOptions } from "./client.ts";
import { FAKE_MODEL_ID, fakeEmbed } from "./fake.ts";
import type { ToEmbedder } from "./protocol.ts";

const FAKE_ENTRY = fileURLToPath(new URL("./fake-process.ts", import.meta.url));
const clients: EmbedderClient[] = [];
afterEach(() => {
  for (const client of clients.splice(0)) client.stop();
});

/** A client over the fake child; every child it spawns and every message
 * sent to one is recorded. */
function fakeClient(env: Record<string, string> = {}, options: Partial<EmbedderClientOptions> = {}) {
  const sent: ToEmbedder[] = [];
  const children: { exited: Promise<{ code: number | null; signal: string | null }> }[] = [];
  const client = createEmbedderClient({
    backoffMs: [50, 50, 50],
    ...options,
    spawn: () => {
      const child = forkEmbedder(FAKE_ENTRY, env);
      const send = child.send.bind(child);
      const recorded: EmbedderChild = Object.assign(child, { send: (message: ToEmbedder) => { sent.push(message); send(message); } });
      children.push({ exited: new Promise((done) => child.on("exit", (code, signal) => done({ code, signal }))) });
      return recorded;
    },
  });
  clients.push(client);
  return { client, sent, children };
}

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
const tokens500 = (index: number) => `item${index} ${"word ".repeat(400)}`.slice(0, 2000);

describe("batching", () => {
  it("splits 64 texts of 500 tokens into batches of at most 4,000 tokens", () => {
    const batches = batchesOf(Array.from({ length: 64 }, (_, index) => tokens500(index)));
    expect(batches.map((batch) => batch.length)).toEqual([8, 8, 8, 8, 8, 8, 8, 8]);
  });

  it("cuts a long input to the input limit and never splits one input", () => {
    const [[cut]] = batchesOf(["y".repeat(40_000)]) as [[string]];
    expect(cut).toHaveLength(512 * 4);
    expect(batchesOf(["a", "b", "c"], 1).map((batch) => batch.length)).toEqual([1, 1, 1]);
    expect(batchesOf([])).toEqual([]);
  });
});

describe("the embedder child", () => {
  it("answers in order, with the fake's deterministic vectors, starting on demand", async () => {
    const { client, children } = fakeClient();
    expect(client.status()).toEqual({ state: "stopped" });
    const texts = ["Sam Okafor is the owner's accountant.", "Rita walks the dog.", ""];
    const vectors = await client.embed(texts, "document");
    expect(vectors.map((vector) => [...vector])).toEqual(texts.map((text) => [...fakeEmbed(text)]));
    expect(client.status()).toEqual({ state: "ready", modelId: FAKE_MODEL_ID });
    expect(client.modelId()).toBe(FAKE_MODEL_ID);
    expect(children).toHaveLength(1);
    // Same child for the next request.
    await client.embed(["again"], "query");
    expect(children).toHaveLength(1);
  });

  it("sends a 64 x 500-token request as eight capped batches", async () => {
    const { client, sent } = fakeClient();
    const vectors = await client.embed(Array.from({ length: 64 }, (_, index) => tokens500(index)), "document");
    expect(vectors).toHaveLength(64);
    const embeds = sent.filter((message) => message.type === "embed");
    expect(embeds.map((message) => (message.type === "embed" ? message.texts.length : 0))).toEqual([8, 8, 8, 8, 8, 8, 8, 8]);
  });

  it("stops the child after the idle time and starts it again when asked", async () => {
    const { client, children } = fakeClient({}, { idleMs: 100 });
    await client.embed(["one"], "query");
    const exit = await children[0]!.exited;
    expect(exit).toEqual({ code: 0, signal: null });
    expect(client.status()).toEqual({ state: "stopped" });
    await client.embed(["two"], "query");
    expect(children).toHaveLength(2);
    expect(client.status()).toMatchObject({ state: "ready" });
  });

  it("restarts after a crash, with backoff, and fails only the request in flight", async () => {
    const { client, children } = fakeClient({ FAKE_EMBEDDER_CRASH_ON: "boom" });
    await expect(client.embed(["boom"], "document")).rejects.toMatchObject({ code: "crashed" });
    // Killed: a signal on POSIX, a non-zero exit code on Windows.
    const exit = await children[0]!.exited;
    expect(exit.signal === "SIGKILL" || (exit.code !== null && exit.code !== 0)).toBe(true);
    expect(client.status()).toMatchObject({ state: "backoff", crashes: 1 });
    await expect(client.embed(["too soon"], "document")).rejects.toMatchObject({ code: "backoff" });
    await sleep(80);
    const [vector] = await client.embed(["fine"], "document");
    expect([...vector!]).toEqual([...fakeEmbed("fine")]);
    expect(children).toHaveLength(2);
  });

  it("is degraded after three crashes in the window, until reset", async () => {
    const { client, children } = fakeClient({ FAKE_EMBEDDER_CRASH_ON: "boom" });
    for (let crash = 1; crash <= 3; crash += 1) {
      await expect(client.embed(["boom"], "document")).rejects.toMatchObject({ code: crash < 3 ? "crashed" : "degraded" });
      await sleep(80);
    }
    expect(client.status()).toEqual({ state: "degraded", crashes: 3 });
    await expect(client.embed(["fine"], "document")).rejects.toMatchObject({ code: "degraded" });
    expect(children).toHaveLength(3);
    client.reset();
    expect(client.status()).toEqual({ state: "stopped" });
    expect(await client.embed(["fine"], "document")).toHaveLength(1);
  });

  it("forgets crashes older than the window", async () => {
    let clock = 0;
    const { client } = fakeClient({ FAKE_EMBEDDER_CRASH_ON: "boom" }, { now: () => clock, crashWindowMs: 1_000, backoffMs: [0, 0, 0] });
    for (const at of [0, 600, 1_200, 1_800]) {
      clock = at;
      await expect(client.embed(["boom"], "document")).rejects.toMatchObject({ code: "crashed" });
    }
    expect(client.status()).toMatchObject({ state: "backoff", crashes: 2 });
  });

  it("reports a missing runtime as unavailable, not as a crash", async () => {
    const reason = "The embedding runtime is not installed.";
    const { client, children } = fakeClient({ FAKE_EMBEDDER_UNAVAILABLE: reason });
    await expect(client.embed(["x"], "query")).rejects.toMatchObject({ code: "unavailable", message: reason });
    expect(await children[0]!.exited).toEqual({ code: 0, signal: null });
    expect(client.status()).toEqual({ state: "unavailable", reason });
    await expect(client.embed(["x"], "query")).rejects.toMatchObject({ code: "unavailable" });
    expect(children).toHaveLength(1);
  });

  it("keeps the server's event loop free while the child works", async () => {
    const { client } = fakeClient({ FAKE_EMBEDDER_BUSY_MS: "400" });
    await client.embed(["warm up"], "query");
    let last = performance.now();
    let worst = 0;
    const timer = setInterval(() => {
      const at = performance.now();
      worst = Math.max(worst, at - last);
      last = at;
    }, 5);
    try {
      await client.embed(["a", "b"], "document");
    } finally {
      clearInterval(timer);
    }
    expect(worst).toBeLessThan(50);
  });

  it("starts the child with a minimal environment: no NODE_PATH, no NODE_OPTIONS", async () => {
    const out = join(mkdtempSync(join(tmpdir(), "omb-embedder-env-")), "env.json");
    const saved = { NODE_PATH: process.env.NODE_PATH, NODE_OPTIONS: process.env.NODE_OPTIONS };
    process.env.NODE_PATH = "/somewhere/node_modules";
    process.env.NODE_OPTIONS = "--require /somewhere/hook.js";
    try {
      const { client } = fakeClient({ FAKE_EMBEDDER_ENV_OUT: out });
      await client.embed(["x"], "query");
    } finally {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
    const env = JSON.parse(readFileSync(out, "utf8")) as Record<string, string>;
    expect(env.NODE_PATH).toBeUndefined();
    expect(env.NODE_OPTIONS).toBeUndefined();
    expect(env.ELECTRON_RUN_AS_NODE).toBe("1");
    expect(embedderEnv({ A: "1" }, { PATH: "/bin", NODE_PATH: "/x", SECRET_TOKEN: "t" })).toEqual({ PATH: "/bin", A: "1", ELECTRON_RUN_AS_NODE: "1" });
  });
});
