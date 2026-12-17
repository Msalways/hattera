// Hattera refreshes its copy of models.dev's catalog by itself, about twice
// a day, so a model listed free keeps counting as free past the 24-hour
// expiry of a dated free price. Every fetch here is an injected fake and the
// clock is the test's own: nothing reaches the network, and no real timer
// runs.
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { FREE_PRICE_MAX_AGE_MS, modelPriceOf, type PriceListRefreshOff } from "../../shared/routing.ts";
import { openCodeListedPrices, resetOpenCodeListedPrices, setOpenCodeModelsDevSource } from "../drivers/acp/opencode-listed-prices.ts";
import { CATALOG_DISABLE_ENV, MODELS_DEV_URL, ModelCatalogStore, modelCatalogCachePath } from "./catalog.ts";
import {
  ModelCatalogRefresher,
  REFRESH_INTERVAL_MS,
  REFRESH_JITTER_MS,
  RETRY_BASE_MS,
  RETRY_JITTER,
  RETRY_MAX_MS,
  STARTUP_DELAY_MS,
  WAKE_MAX_MS,
  modelCatalogRefreshPolicy,
  type ModelCatalogRefreshState,
} from "./refresher.ts";
import { MODEL_CATALOG_SCHEMA, packCatalog, trimModelsDevCatalog } from "./trim.ts";

const HOUR = 3_600_000;
const T0 = Date.parse("2026-12-15T00:00:00Z");
const dirs: string[] = [];
afterEach(() => {
  setOpenCodeModelsDevSource(null);
  resetOpenCodeListedPrices();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "omb-catalog-refresh-")));
  dirs.push(dir);
  return dir;
}

/** models.dev's shape: one provider with a free and a metered model. */
const catalogBody = (freeCost = { input: 0, output: 0 }) => ({
  opencode: {
    id: "opencode", name: "OpenCode", env: ["OPENCODE_API_KEY"], npm: "@ai-sdk/openai-compatible", api: "https://api.example.invalid/v1",
    models: Object.fromEntries([["free-model", freeCost], ["paid-model", { input: 3, output: 15 }]].map(([id, cost]) => [id as string, {
      id, name: id, tool_call: true, reasoning: false, attachment: false, modalities: { input: ["text"], output: ["text"] },
      release_date: "2026-01-01", limit: { context: 128_000, output: 4096 }, cost,
    }])),
  },
});

/** The test's own clock and timers. */
class Clock {
  now = T0;
  private timers: Array<{ at: number; run: () => void }> = [];
  setTimer = (run: () => void, ms: number) => {
    const timer = { at: this.now + ms, run };
    this.timers.push(timer);
    return timer;
  };
  clearTimer = (timer: unknown) => {
    this.timers = this.timers.filter((one) => one !== timer);
  };
  get pending(): number[] {
    return this.timers.map((timer) => timer.at).sort((a, b) => a - b);
  }
  /** Run every timer due up to `at`, in order, letting each refresh finish. */
  async advanceTo(at: number, refresher: ModelCatalogRefresher): Promise<void> {
    for (;;) {
      await refresher.idle();
      this.timers.sort((a, b) => a.at - b.at);
      const next = this.timers[0];
      if (!next || next.at > at) break;
      this.timers.shift();
      this.now = Math.max(this.now, next.at);
      next.run();
      await refresher.idle();
    }
    this.now = at;
  }
  /** Run the timers already due, without waiting for what they start. */
  fireDue(): void {
    for (const timer of this.timers.filter((one) => one.at <= this.now)) {
      this.timers = this.timers.filter((one) => one !== timer);
      timer.run();
    }
  }
  /** A computer that slept: the wall clock jumps, no timer ran meanwhile. */
  sleepUntil(at: number): void {
    this.now = at;
  }
}

interface Setup {
  clock: Clock;
  store: ModelCatalogStore;
  refresher: ModelCatalogRefresher;
  fetch: ReturnType<typeof vi.fn>;
  refreshed: ReturnType<typeof vi.fn>;
  dataDir: string;
  off: { value: PriceListRefreshOff | null };
}

function setup(options: { random?: () => number; cachedAt?: number; reply?: () => Response | Promise<Response> } = {}): Setup {
  const clock = new Clock();
  const dataDir = tempDir();
  if (options.cachedAt !== undefined) {
    const path = modelCatalogCachePath(dataDir);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({
      schema: MODEL_CATALOG_SCHEMA, updatedAt: new Date(options.cachedAt).toISOString(),
      source: { name: "models.dev", url: MODELS_DEV_URL }, providers: packCatalog(trimModelsDevCatalog(catalogBody())),
    }));
  }
  const off = { value: null as PriceListRefreshOff | null };
  const fetch = vi.fn(async () => options.reply ? options.reply() : new Response(JSON.stringify(catalogBody()), { status: 200 }));
  const store = new ModelCatalogStore({
    dataDir, env: {}, openCodeCachePath: null, now: () => clock.now, log: () => {},
    fetch: fetch as unknown as typeof globalThis.fetch,
    readSnapshot: () => JSON.stringify({ schema: MODEL_CATALOG_SCHEMA, updatedAt: new Date(T0 - 60 * 24 * HOUR).toISOString(), source: { name: "models.dev", url: MODELS_DEV_URL }, providers: packCatalog(trimModelsDevCatalog(catalogBody())) }),
    fetchDisabled: () => off.value !== null,
  });
  const refreshed = vi.fn();
  const refresher = new ModelCatalogRefresher({
    store, off: () => off.value, onRefreshed: refreshed, now: () => clock.now,
    random: options.random ?? (() => 0.5), setTimer: clock.setTimer, clearTimer: clock.clearTimer, log: () => {},
  });
  return { clock, store, refresher, fetch, refreshed, dataDir, off };
}

describe("the schedule", () => {
  it("picks an interval that renews a free price well inside its 24-hour expiry", () => {
    // The longest wait after a good refresh, then every retry of a failing
    // one, still lands before a free price dated at that refresh expires.
    const longest = REFRESH_INTERVAL_MS + REFRESH_JITTER_MS;
    expect(longest).toBeLessThanOrEqual(13 * HOUR);
    let retries = 0;
    let at = longest;
    for (let failures = 1; ; failures += 1) {
      at += Math.min(RETRY_BASE_MS * 2 ** (failures - 1), RETRY_MAX_MS) * (1 + RETRY_JITTER);
      if (at >= FREE_PRICE_MAX_AGE_MS) break;
      retries += 1;
    }
    expect(retries).toBeGreaterThanOrEqual(4);
  });

  it("refreshes at startup after a short random delay when the copy is stale, missing or dated ahead", async () => {
    for (const cachedAt of [T0 - REFRESH_INTERVAL_MS, T0 - 3 * 24 * HOUR, undefined, T0 + HOUR]) {
      for (const random of [0, 0.999]) {
        const { clock, refresher, fetch } = setup({ cachedAt, random: () => random });
        refresher.start();
        const due = refresher.status().nextAt!;
        expect(due).toBeGreaterThanOrEqual(T0 + STARTUP_DELAY_MS.min);
        expect(due).toBeLessThan(T0 + STARTUP_DELAY_MS.max);
        await clock.advanceTo(due - 1, refresher);
        expect(fetch).not.toHaveBeenCalled();
        await clock.advanceTo(due, refresher);
        expect(fetch).toHaveBeenCalledTimes(1);
        refresher.stop();
      }
    }
  });

  it("skips the startup refresh while the copy is younger than the interval, and keeps its due time", async () => {
    const cachedAt = T0 - 5 * HOUR;
    const { clock, refresher, fetch } = setup({ cachedAt, random: () => 0 });
    refresher.start();
    expect(refresher.status().nextAt).toBe(cachedAt + REFRESH_INTERVAL_MS);
    await clock.advanceTo(cachedAt + REFRESH_INTERVAL_MS - 1, refresher);
    expect(fetch).not.toHaveBeenCalled();
    // The timer wakes at least every WAKE_MAX_MS meanwhile.
    expect(clock.pending[0]! - clock.now).toBeLessThanOrEqual(WAKE_MAX_MS);
    await clock.advanceTo(cachedAt + REFRESH_INTERVAL_MS, refresher);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("keeps each next refresh between the interval and the interval plus the jitter after the last", async () => {
    for (const random of [0, 0.25, 0.999]) {
      const { clock, refresher, fetch, refreshed } = setup({ cachedAt: T0 - 2 * REFRESH_INTERVAL_MS, random: () => random });
      refresher.start();
      await clock.advanceTo(T0 + STARTUP_DELAY_MS.max, refresher);
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(refreshed).toHaveBeenCalledTimes(1);
      const last = refresher.status().lastSuccessAt!;
      const next = refresher.status().nextAt!;
      expect(next - last).toBeGreaterThanOrEqual(REFRESH_INTERVAL_MS);
      expect(next - last).toBeLessThan(REFRESH_INTERVAL_MS + REFRESH_JITTER_MS);
      expect(next - last).toBe(REFRESH_INTERVAL_MS + Math.floor(random * REFRESH_JITTER_MS));
      refresher.stop();
    }
  });

  it("refreshes soon after a computer wakes from sleeping through the due time", async () => {
    const { clock, refresher, fetch } = setup({ cachedAt: T0 - HOUR });
    refresher.start();
    // Asleep for a day: no timer ran, then the next wake reads the clock.
    clock.sleepUntil(T0 + 24 * HOUR);
    await clock.advanceTo(T0 + 24 * HOUR + WAKE_MAX_MS, refresher);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

describe("a failed refresh", () => {
  it("keeps the old copy byte for byte, backs off, says why, and returns to the schedule after a success", async () => {
    let fail = true;
    const { clock, refresher, fetch, refreshed, dataDir } = setup({
      cachedAt: T0 - 20 * HOUR,
      reply: () => fail ? new Response("{}", { status: 503 }) : new Response(JSON.stringify(catalogBody()), { status: 200 }),
    });
    const before = readFileSync(modelCatalogCachePath(dataDir), "utf8");
    refresher.start();
    const waits: number[] = [];
    let last = clock.now;
    for (let attempt = 1; attempt <= 6; attempt += 1) {
      await clock.advanceTo(refresher.status().nextAt!, refresher);
      expect(fetch).toHaveBeenCalledTimes(attempt);
      if (attempt > 1) waits.push(clock.now - last);
      last = clock.now;
    }
    expect(readFileSync(modelCatalogCachePath(dataDir), "utf8")).toBe(before);
    expect(refreshed).not.toHaveBeenCalled();
    // random 0.5: each wait is its base plus an eighth.
    const base = (n: number) => Math.min(RETRY_BASE_MS * 2 ** (n - 1), RETRY_MAX_MS);
    expect(waits).toEqual([1, 2, 3, 4, 5].map((n) => base(n) + Math.floor(base(n) * RETRY_JITTER * 0.5)));
    expect(Math.max(...waits)).toBeLessThanOrEqual(RETRY_MAX_MS * (1 + RETRY_JITTER));
    expect(refresher.status()).toMatchObject({ lastSuccessAt: null, lastFailure: { at: clock.now, reason: "models.dev returned HTTP 503" }, source: "hattera" });

    fail = false;
    await clock.advanceTo(refresher.status().nextAt!, refresher);
    expect(refreshed).toHaveBeenCalledTimes(1);
    const status = refresher.status();
    expect(status.lastSuccessAt).toBe(clock.now);
    expect(status.nextAt! - clock.now).toBe(REFRESH_INTERVAL_MS + Math.floor(0.5 * REFRESH_JITTER_MS));
    expect(status.updatedAt).toBe(clock.now);
  });

  it("a timed-out or invalid reply counts as a failure too", async () => {
    const { clock, refresher } = setup({ cachedAt: T0 - 20 * HOUR, reply: () => new Response("<html>", { status: 200 }) });
    refresher.start();
    await clock.advanceTo(refresher.status().nextAt!, refresher);
    expect(refresher.status().lastFailure?.reason).toBe("models.dev returned invalid JSON");
  });
});

describe("one fetch at a time", () => {
  it("shares a running refresh with Refresh now, and re-reads the engines once", async () => {
    let release!: (response: Response) => void;
    const { clock, refresher, fetch, refreshed } = setup({ cachedAt: T0 - 20 * HOUR, reply: () => new Promise<Response>((resolve) => { release = resolve; }) });
    refresher.start();
    clock.sleepUntil(refresher.status().nextAt!);
    clock.fireDue();
    expect(refresher.status().refreshing).toBe(true);
    const now = refresher.refreshNow();
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    release(new Response(JSON.stringify(catalogBody()), { status: 200 }));
    await now;
    await refresher.idle();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(refreshed).toHaveBeenCalledTimes(1);
  });

  it("Refresh now forces a fetch of a fresh copy and moves the schedule", async () => {
    const { clock, refresher, fetch, refreshed } = setup({ cachedAt: T0 - HOUR });
    refresher.start();
    await expect(refresher.refreshNow()).resolves.toEqual({ off: null });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(refreshed).toHaveBeenCalledTimes(1);
    expect(refresher.status().nextAt).toBe(clock.now + REFRESH_INTERVAL_MS + Math.floor(0.5 * REFRESH_JITTER_MS));
    expect(clock.pending).toHaveLength(1);
  });

  it("re-reads the engines after a 304 too: it renews the copy's date", async () => {
    let first = true;
    const { clock, refresher, refreshed, store } = setup({
      cachedAt: T0 - 20 * HOUR,
      reply: () => first ? (first = false, new Response(JSON.stringify(catalogBody()), { status: 200, headers: { etag: '"x"' } })) : new Response(null, { status: 304 }),
    });
    refresher.start();
    await clock.advanceTo(refresher.status().nextAt!, refresher);
    await clock.advanceTo(refresher.status().nextAt!, refresher);
    expect(refreshed).toHaveBeenCalledTimes(2);
    expect(store.cachedAt()).toBe(clock.now);
  });
});

describe("where it is off", () => {
  const personal: ModelCatalogRefreshState = { env: {}, setting: undefined, hostedWorkspace: false, cloudHome: false, organisationManaged: false, enterprise: false };

  it("is on by default on a personal install, and off by setting, environment or an install someone else runs", () => {
    expect(modelCatalogRefreshPolicy(personal)).toBeNull();
    expect(modelCatalogRefreshPolicy({ ...personal, setting: true })).toBeNull();
    expect(modelCatalogRefreshPolicy({ ...personal, setting: false })).toBe("setting");
    expect(modelCatalogRefreshPolicy({ ...personal, env: { [CATALOG_DISABLE_ENV]: "1" } })).toBe("env");
    expect(modelCatalogRefreshPolicy({ ...personal, env: { [CATALOG_DISABLE_ENV]: "0" } })).toBeNull();
    expect(modelCatalogRefreshPolicy({ ...personal, hostedWorkspace: true })).toBe("hosted-workspace");
    expect(modelCatalogRefreshPolicy({ ...personal, cloudHome: true })).toBe("cloud-home");
    expect(modelCatalogRefreshPolicy({ ...personal, organisationManaged: true })).toBe("organisation-managed");
    expect(modelCatalogRefreshPolicy({ ...personal, enterprise: true })).toBe("enterprise");
    // The setting cannot turn it on where someone else runs the install.
    for (const managed of ["hostedWorkspace", "cloudHome", "organisationManaged", "enterprise"] as const) {
      expect(modelCatalogRefreshPolicy({ ...personal, setting: true, [managed]: true })).not.toBeNull();
    }
  });

  it("never fetches while off, refuses Refresh now, and picks up when the policy allows it again", async () => {
    for (const reason of ["setting", "env", "organisation-managed", "hosted-workspace"] as const) {
      const { clock, refresher, fetch, off } = setup({ cachedAt: T0 - 3 * 24 * HOUR });
      off.value = reason;
      refresher.start();
      await clock.advanceTo(T0 + 3 * 24 * HOUR, refresher);
      await expect(refresher.refreshNow()).resolves.toEqual({ off: reason });
      expect(fetch).not.toHaveBeenCalled();
      expect(refresher.status()).toMatchObject({ off: reason, nextAt: null });
      off.value = null;
      await clock.advanceTo(clock.now + WAKE_MAX_MS, refresher);
      expect(fetch).toHaveBeenCalledTimes(1);
      refresher.stop();
    }
  });
});

describe("a still-free model", () => {
  /** The OpenCode driver's price for `opencode/free-model`, read as the
   * pool reads it at `now`. OpenCode's own file is absent here. */
  const freeModelPrice = (now: number) => modelPriceOf(openCodeListedPrices({ HOME: tempDir() })("opencode/free-model"), now);

  it("stays free across the 24-hour mark while refreshes succeed", async () => {
    const { clock, refresher, store, refreshed } = setup({ cachedAt: T0 - 20 * HOUR, random: () => 0.999 });
    setOpenCodeModelsDevSource(() => store.get());
    // What the engine listed at its last catalog read; re-read on each refresh.
    let listed = freeModelPrice(clock.now);
    refreshed.mockImplementation(() => { listed = openCodeListedPrices({ HOME: tempDir() })("opencode/free-model") as typeof listed; });
    expect(listed).toMatchObject({ basis: "free", source: "provider-listed", asOf: T0 - 20 * HOUR });
    refresher.start();
    for (let hour = 1; hour <= 72; hour += 1) {
      await clock.advanceTo(T0 + hour * HOUR, refresher);
      expect(modelPriceOf(listed, clock.now).basis, `hour ${hour}`).toBe("free");
    }
    expect(refreshed.mock.calls.length).toBeGreaterThanOrEqual(5);
  });

  it("stops counting as free a day after the last good refresh when every refresh fails", async () => {
    const { clock, refresher, store } = setup({ cachedAt: T0 - 20 * HOUR, reply: () => new Response("{}", { status: 503 }) });
    setOpenCodeModelsDevSource(() => store.get());
    const listed = openCodeListedPrices({ HOME: tempDir() })("opencode/free-model");
    refresher.start();
    await clock.advanceTo(T0 + 3 * HOUR, refresher);
    expect(modelPriceOf(listed, clock.now).basis).toBe("free");
    await clock.advanceTo(T0 + 5 * HOUR, refresher);
    expect(modelPriceOf(listed, clock.now).basis).toBe("unknown");
  });
});
