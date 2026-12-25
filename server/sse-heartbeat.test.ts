import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { startHeartbeat } from "./sse-heartbeat.ts";

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

const stream = () => ({ write: vi.fn((_chunk: string) => true), end: vi.fn() });

it("pings while the session lives, and ends the stream once it does not", () => {
  const res = stream();
  let live = true;
  startHeartbeat(res, () => live, 1_000);
  vi.advanceTimersByTime(2_000);
  expect(res.write).toHaveBeenCalledTimes(2);
  expect(res.write).toHaveBeenLastCalledWith(': keepalive\n\ndata: {"kind":"ping"}\n\n');
  live = false;
  vi.advanceTimersByTime(5_000);
  expect(res.write).toHaveBeenCalledTimes(2);
  expect(res.end).toHaveBeenCalledOnce();
});

it("ends one stream, once, and logs why when its session cannot be checked", () => {
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  const broken = stream();
  const other = stream();
  // sessions.isLive prunes and saves expired sessions, which a full disk refuses.
  startHeartbeat(broken, () => { throw new Error("ENOSPC: no space left on device"); }, 1_000);
  startHeartbeat(other, () => true, 1_000);
  expect(() => vi.advanceTimersByTime(3_000)).not.toThrow();
  expect(broken.end).toHaveBeenCalledOnce();
  expect(broken.write).not.toHaveBeenCalled();
  expect(other.write).toHaveBeenCalledTimes(3);
  expect(logged).toHaveBeenCalledOnce();
  expect(String(logged.mock.calls[0])).toContain("ENOSPC");
});

it("survives a socket that went away, and stops when told", () => {
  const res = stream();
  res.write.mockImplementation(() => { throw new Error("write after end"); });
  const stop = startHeartbeat(res, () => true, 1_000);
  expect(() => vi.advanceTimersByTime(1_000)).not.toThrow();
  stop();
  vi.advanceTimersByTime(5_000);
  expect(res.write).toHaveBeenCalledOnce();
});
