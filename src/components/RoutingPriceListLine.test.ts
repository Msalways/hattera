// @vitest-environment happy-dom
// Settings, Model routing: the model price list's line. It names where the
// list came from and its date, how the last refresh went (a failure keeps
// the list and says so), when the next one is due, and "Refresh now"; where
// Hattera does not fetch the list by itself it says why and offers no button.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { serveFakeApi } from "@/testing/fake-api";
import { createServerCache, ServerCacheContext } from "@/state/server-cache";
import type { PriceListStatus } from "../../shared/routing";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const server = vi.hoisted(() => ({
  calls: [] as Array<{ path: string; method: string }>,
  handle: (_path: string, _method: string): unknown => ({}),
}));
serveFakeApi((path, method) => {
  server.calls.push({ path, method });
  return server.handle(path, method);
});

const { RoutingPriceListLine } = await import("./RoutingPriceListLine");

const UPDATED = Date.UTC(2026, 11, 14, 8);
const LATER = Date.UTC(2026, 11, 15, 9);
let state: PriceListStatus;
let host: HTMLDivElement;
let root: Root;

const status = (overrides: Partial<PriceListStatus> = {}): PriceListStatus => ({
  source: "bundled", updatedAt: UPDATED, off: null, refreshing: false, lastSuccessAt: null, lastFailure: null, nextAt: UPDATED + 12 * 3_600_000, ...overrides,
});

async function mount(initial: PriceListStatus): Promise<void> {
  state = initial;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(createElement(ServerCacheContext.Provider, { value: createServerCache() }, createElement(RoutingPriceListLine))));
  await vi.waitFor(() => expect(host.querySelector("[data-price-list]")).not.toBeNull());
}

const line = () => host.querySelector<HTMLElement>("[data-price-list]")!;
const refreshButton = () => [...line().querySelectorAll("button")].find((node) => node.textContent === "Refresh now");

beforeEach(() => {
  server.calls.length = 0;
  server.handle = (path, method) => {
    if (path === "/api/routing/price-list" && method === "GET") return state;
    throw new Error(`unexpected ${method} ${path}`);
  };
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

describe("the price list line", () => {
  it("names each source and the list's date", async () => {
    await mount(status());
    expect(line().getAttribute("data-price-list")).toBe("bundled");
    expect(line().textContent).toContain("the list that ships with Hattera");
    expect(line().textContent).toContain(new Date(UPDATED).toLocaleString());
    expect(line().textContent).toContain(`Next refresh around ${new Date(UPDATED + 12 * 3_600_000).toLocaleString()}`);
    await act(async () => root.unmount());
    host.remove();

    await mount(status({ source: "opencode" }));
    expect(line().textContent).toContain("OpenCode's catalog file");
    await act(async () => root.unmount());
    host.remove();

    await mount(status({ source: "none", updatedAt: null }));
    expect(line().textContent).toContain("No model price list is available.");
  });

  it("refreshes now and shows the new date and the result", async () => {
    await mount(status());
    server.handle = (path, method) => {
      if (path === "/api/routing/price-list/refresh" && method === "POST") {
        state = status({ source: "hattera", updatedAt: LATER, lastSuccessAt: LATER, nextAt: LATER + 12 * 3_600_000 });
        return state;
      }
      if (path === "/api/routing/price-list" && method === "GET") return state;
      throw new Error(`unexpected ${method} ${path}`);
    };
    await act(async () => refreshButton()!.click());
    expect(server.calls.some((call) => call.path === "/api/routing/price-list/refresh" && call.method === "POST")).toBe(true);
    expect(line().getAttribute("data-price-list")).toBe("hattera");
    expect(line().textContent).toContain("Hattera's own fetch from models.dev");
    expect(line().querySelector("[data-price-list-last]")!.getAttribute("data-price-list-last")).toBe("ok");
    expect(line().textContent).toContain(`Last refreshed at ${new Date(LATER).toLocaleString()}`);
  });

  it("says a refresh failed and that the list is kept, until one succeeds", async () => {
    await mount(status({ source: "hattera", lastSuccessAt: UPDATED, lastFailure: { at: LATER, reason: "models.dev returned HTTP 503" } }));
    const last = line().querySelector("[data-price-list-last]")!;
    expect(last.getAttribute("data-price-list-last")).toBe("failed");
    expect(last.textContent).toContain("models.dev returned HTTP 503");
    expect(last.textContent).toContain("The list above is kept.");
    expect(refreshButton()).toBeDefined();
  });

  it("shows a refresh in progress with the button disabled", async () => {
    await mount(status({ refreshing: true }));
    expect(line().textContent).toContain("Refreshing now");
    expect(refreshButton()!.disabled).toBe(true);
  });

  it("says why Hattera does not fetch it here, with no button", async () => {
    await mount(status({ off: "organisation-managed", nextAt: null }));
    expect(line().querySelector("[data-price-list-off]")!.textContent).toContain("while an organization manages this desktop");
    expect(refreshButton()).toBeUndefined();
  });

  it("shows the server's refusal of Refresh now", async () => {
    await mount(status());
    server.handle = (path, method) => {
      if (path === "/api/routing/price-list/refresh" && method === "POST") throw new Error("Only this installation's administrator can refresh the price list.");
      if (path === "/api/routing/price-list" && method === "GET") return state;
      throw new Error(`unexpected ${method} ${path}`);
    };
    await act(async () => refreshButton()!.click());
    await vi.waitFor(() => expect(line().querySelector("[role=alert]")?.textContent).toContain("administrator"));
  });
});
