// @vitest-environment happy-dom
// Server reads by key (UI-05): one request per key, a write's answer for
// every reader, and a refetch of what is on screen after a stream gap.
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createServerCache, ServerCacheContext, useServerResource, type ServerCache } from "./server-cache";

const settle = async () => { for (let i = 0; i < 4; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

let root: Root | null = null;
afterEach(() => {
  if (root) flushSync(() => root!.unmount());
  root = null;
});
function View({ name, load }: { name: string; load: () => Promise<string> }) {
  const pool = useServerResource("routing.pool", load);
  return createElement("p", { "data-name": name }, pool.status === "ready" ? pool.data : pool.status === "error" ? `error ${pool.error.message} ${pool.data ?? ""}` : "loading");
}
function mount(cache: ServerCache, views: Array<{ name: string; load: () => Promise<string> }>) {
  const container = document.createElement("div");
  root = createRoot(container);
  flushSync(() => root!.render(createElement(ServerCacheContext.Provider, { value: cache }, views.map((view) => createElement(View, { key: view.name, ...view })))));
  return (name: string) => container.querySelector(`[data-name="${name}"]`)?.textContent;
}

describe("server cache", () => {
  it("shows what it holds while a view that mounts asks again", async () => {
    const cache = createServerCache();
    let version = 1;
    const load = vi.fn(async () => `pool v${version}`);
    await cache.fetch("routing.pool", load);
    version = 2;
    const slow = deferred<string>();
    const text = mount(cache, [{ name: "settings", load: () => slow.promise }]);
    expect(text("settings")).toBe("pool v1");
    slow.resolve("pool v2");
    await settle();
    expect(text("settings")).toBe("pool v2");
  });

  it("asks once for a key two views read", async () => {
    const load = vi.fn(async () => "pool v1");
    const text = mount(createServerCache(), [{ name: "settings", load }, { name: "room", load }]);
    expect(text("settings")).toBe("loading");
    await settle();
    expect(load).toHaveBeenCalledTimes(1);
    expect([text("settings"), text("room")]).toEqual(["pool v1", "pool v1"]);
  });

  it("gives a write's answer to every reader", async () => {
    const cache = createServerCache();
    const text = mount(cache, [{ name: "settings", load: async () => "pool v1" }, { name: "room", load: async () => "pool v1" }]);
    await settle();
    flushSync(() => cache.set("routing.pool", "pool v2"));
    expect([text("settings"), text("room")]).toEqual(["pool v2", "pool v2"]);
  });

  it("drops an answer that was asked before a write", async () => {
    const cache = createServerCache();
    const slow = deferred<string>();
    const text = mount(cache, [{ name: "settings", load: () => slow.promise }]);
    flushSync(() => cache.set("routing.pool", "written"));
    slow.resolve("older");
    await settle();
    expect(text("settings")).toBe("written");
  });

  it("asks again for what is on screen after a gap, and forgets the rest", async () => {
    const cache = createServerCache();
    let version = 1;
    const load = vi.fn(async () => `pool v${version}`);
    const forgotten = vi.fn(async () => "health");
    void cache.fetch("routing.health", forgotten);
    const text = mount(cache, [{ name: "settings", load }]);
    await settle();
    version = 2;
    await cache.refetchAll();
    await settle();
    expect(text("settings")).toBe("pool v2");
    expect(load).toHaveBeenCalledTimes(2);
    expect(forgotten).toHaveBeenCalledTimes(1);
    expect(cache.read("routing.health").status).toBe("loading");
  });

  it("on a frame asks again for matching keys on screen, never shows an answer the frame made old, and forgets the rest", async () => {
    const cache = createServerCache();
    const answers = [deferred<string>(), deferred<string>()];
    let calls = 0;
    const load = vi.fn(() => answers[calls++]!.promise);
    void cache.fetch("routing.runs:unread", vi.fn(async () => "nobody reads this"));
    await settle();
    const text = mount(cache, [{ name: "settings", load }]);
    // a frame lands while the first read is out: its answer is already old
    cache.invalidate((key) => key.startsWith("routing.runs:") || key === "routing.pool");
    cache.invalidate((key) => key === "routing.pool");
    answers[0]!.resolve("pool v1");
    await settle();
    expect(text("settings")).toBe("loading");
    answers[1]!.resolve("pool v2");
    await settle();
    expect(text("settings")).toBe("pool v2");
    expect(load).toHaveBeenCalledTimes(2);
    expect(cache.read("routing.runs:unread").status).toBe("loading");
  });

  it("keeps the last answer beside a failed refresh", async () => {
    const cache = createServerCache();
    let fail = false;
    const text = mount(cache, [{ name: "settings", load: async () => { if (fail) throw new Error("offline"); return "pool v1"; } }]);
    await settle();
    fail = true;
    await cache.refetchAll();
    await settle();
    expect(text("settings")).toBe("error offline pool v1");
  });
});
