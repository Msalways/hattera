import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { describe, expect, it, vi } from "vitest";

import { holdRequests } from "../../shared/request-listener.mjs";
import { callHandler } from "../testing/raw-target.ts";
import { answerFailure, readBody } from "./http.ts";

/** A request body that arrives in exactly these chunks. */
const request = (chunks: Buffer[]) => Readable.from(chunks) as unknown as IncomingMessage;

/** Split a UTF-8 buffer inside the first multi-byte character after `from`. */
function splitInsideCharacter(bytes: Buffer, from: number): [Buffer, Buffer] {
  let cut = from;
  while ((bytes[cut]! & 0xc0) !== 0x80) cut += 1;
  return [bytes.subarray(0, cut), bytes.subarray(cut)];
}

describe("readBody", () => {
  it("keeps a character whole when a chunk boundary splits it", async () => {
    const text = "مرحبا بالعالم 中文 😀 ".repeat(50);
    const bytes = Buffer.from(JSON.stringify({ text }));
    const body = await readBody(request(splitInsideCharacter(bytes, 100)));
    expect(body.text).toBe(text);
  });

  it("keeps every character whole across many small chunks", async () => {
    const text = "مرحبا 中文 😀".repeat(20);
    const bytes = Buffer.from(JSON.stringify({ text }));
    const chunks: Buffer[] = [];
    for (let at = 0; at < bytes.length; at += 7) chunks.push(bytes.subarray(at, at + 7));
    const body = await readBody(request(chunks));
    expect(body.text).toBe(text);
  });

  it("still refuses a body over the limit", async () => {
    const bytes = Buffer.from(JSON.stringify({ text: "中".repeat(100) }));
    await expect(readBody(request(splitInsideCharacter(bytes, 10)), 64)).rejects.toMatchObject({ status: 413 });
  });
});

describe("answerFailure", () => {
  const clientCode = (error: unknown) => (error as { code?: unknown } | undefined)?.code === "known" ? "known" : undefined;
  const answer = (error: unknown) => callHandler((_req, res) => answerFailure(res, error, clientCode), "/");

  it("answers the error's status and message, and only a code clients act on", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await answer(Object.assign(new Error("busy"), { status: 409, code: "known" }))).toEqual({ status: 409, body: '{"error":"busy","code":"known"}' });
    expect(await answer(Object.assign(new Error("gone"), { code: "ENOENT" }))).toEqual({ status: 500, body: '{"error":"gone"}' });
    // writeHead refuses such a status, which would hide what broke.
    expect(await answer(Object.assign(new Error("odd"), { status: 42 }))).toEqual({ status: 500, body: '{"error":"odd"}' });
    expect(await answer("text")).toEqual({ status: 500, body: '{"error":"text"}' });
    expect(await answer(undefined)).toEqual({ status: 500, body: '{"error":"undefined"}' });
    // Every one with no status of its own is logged; the 409 is an answer.
    const lines = logged.mock.calls.map((call) => String(call[0]));
    logged.mockRestore();
    expect(lines).toHaveLength(4);
    expect(lines[0]).toMatch(/^\[http\] answered 500: .*gone\n\s+at /);
  });

  it("hands the original error on once the response has begun, so that one is logged", async () => {
    const original = new Error("what really broke");
    const logged: unknown[] = [];
    let dropped = false;
    const res = { headersSent: true, writableEnded: false, destroy: () => { dropped = true; } } as unknown as ServerResponse;
    // As runtime.ts does it: the handler's own catch, inside the holder.
    await holdRequests(async (_req, response) => {
      try { throw original; } catch (error) { answerFailure(response, error, clientCode); }
    }, (error) => logged.push(error))({} as IncomingMessage, res);
    expect(logged).toEqual([original]);
    expect(dropped).toBe(true);
  });
});
