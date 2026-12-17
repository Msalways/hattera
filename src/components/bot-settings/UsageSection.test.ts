// @vitest-environment happy-dom
// UI-55: a bot's Usage section is one line and the way to the one Usage
// page, not a second usage page.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as stubbedStore from "@/state/store";

const fixture = vi.hoisted(() => ({ dispatch: vi.fn() }));
vi.mock("@/state/app-store", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/state/app-store")>(),
  ...(await import("@/testing/store-hooks")).storeHooksFrom(() => stubbedStore.useStore()),
}));
vi.mock("@/state/store", () => ({
  useStore: () => ({ state: { instances: [] }, dispatch: fixture.dispatch }),
}));

const { UsageSection, botUsageLine } = await import("./UsageSection");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const bot = (usage?: Record<string, unknown>) => ({
  id: "pepper", name: "Pepper",
  modelSelection: { instanceId: "fixture", model: "fixture-model" },
  tasks: [{ threadId: "t1", title: "t1", createdAt: 1, ...(usage ? { usage } : {}) }],
}) as any;

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  fixture.dispatch.mockClear();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

describe("a bot's Usage section", () => {
  it("says what the bot spent in one line", () => {
    expect(botUsageLine(bot({ input: 12_000, cachedInput: 10_000, output: 500, costUsd: 0.25, turns: 3 }))).toBe("Pepper so far: $0.25 over 3 replies.");
    // unpriced: the same new-token figure the Usage page shows
    expect(botUsageLine(bot({ input: 12_000, cachedInput: 10_000, output: 500, costUsd: null, turns: 3 }))).toBe("Pepper so far: 2.5k over 3 replies.");
    expect(botUsageLine(bot())).toBe("No usage recorded yet for this bot.");
  });

  it("leads to the one Usage page, and has no table of its own", async () => {
    await act(async () => root.render(createElement(UsageSection, { bot: bot({ input: 100, output: 50, costUsd: 0.01, turns: 1 }) })));
    expect(host.querySelector("[data-bot-usage-line]")?.textContent).toBe("Pepper so far: $0.01 over 1 reply.");
    expect(host.textContent).not.toContain("Turns");
    await act(async () => host.querySelector<HTMLButtonElement>("[data-open-usage]")!.click());
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "toggleAppSettings", open: true, section: "usage" });
  });
});
