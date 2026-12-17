// @vitest-environment happy-dom
// The panel's copy follows the interface mode: Advanced off names only what is shown.
import { createElement } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Bot } from "@/state/store";

const mode = { advanced: false };
vi.mock("@/state/store", () => ({ api: vi.fn(async () => ({ fetchedAt: "", providers: [] })) }));
vi.mock("@/lib/i18n", () => ({ t: (key: string, values?: Record<string, string>) => (values ? `${key}:${JSON.stringify(values)}` : key) }));
vi.mock("@/lib/interface-mode", () => ({ useAdvancedMode: () => mode.advanced }));
vi.mock("./AccountReporting", () => ({ AccountReportingView: () => null }));
vi.mock("./PlanUsageWindows", () => ({ LegacyProviderWindows: () => null }));
vi.mock("./usePlanUsageReport", () => ({
  usePlanUsageReport: () => ({ report: null, loading: false, error: "", now: 0, load: vi.fn(async () => {}) }),
}));

const { ChatUsageEntry } = await import("./ChatUsageDetails");

const bot = {
  id: "bot1", name: "Bot", threadId: "thread1", modelSelection: { instanceId: "inst1", model: "m" },
  tasks: [{ threadId: "thread1", usage: { input: 10, output: 5, costUsd: null, turns: 1, context: { tokens: 500, window: 1000 } } }],
} as unknown as Bot;

let root: Root;
let container: HTMLDivElement;
afterEach(() => { act(() => { root.unmount(); }); container.remove(); document.body.innerHTML = ""; });

async function open(advanced: boolean) {
  mode.advanced = advanced;
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  await act(async () => { root.render(createElement(ChatUsageEntry, { bot, instances: [{ instanceId: "inst1", displayName: "Account", snapshot: { billing: "subscription" } }] as any })); });
  await act(async () => { container.querySelector<HTMLButtonElement>('[data-testid="chat-usage-entry"]')!.click(); });
  return document.querySelector<HTMLElement>('[role="dialog"]')!;
}

describe("Usage panel copy", () => {
  it("Advanced off: plain Usage title, the context meter in words without numbers, no ledger", async () => {
    const dialog = await open(false);
    expect(dialog.querySelector("h2")!.textContent).toBe("chat.usage.details.titleSimple");
    expect(dialog.textContent).toContain("chat.usage.details.subtitleSimpleContext");
    expect(dialog.textContent).toContain("chat.usage.details.contextOccupancy");
    expect(dialog.textContent).toContain("chat.usage.contextLevel.filling");
    expect(dialog.querySelector('[role="meter"]')).not.toBeNull();
    expect(dialog.textContent).not.toContain("contextUsed:");
    expect(dialog.textContent).not.toMatch(/\d+%/);
    expect(dialog.textContent).not.toContain("ledger");
    expect(container.querySelector("button")!.getAttribute("aria-label")).toBe("chat.usage.details.openAriaSimple");
  });

  it("draws the context ring on the entry in both modes; only Advanced adds the number", async () => {
    await open(false);
    const simple = container.querySelector('[data-testid="chat-usage-entry"]')!;
    expect(simple.querySelector("[data-context-ring]")).not.toBeNull();
    expect(simple.textContent).not.toMatch(/\d+%/);
    expect(simple.textContent).toContain("chat.usage.contextLevel.filling");
    act(() => { root.unmount(); });
    container.remove();
    document.body.innerHTML = "";
    await open(true);
    const advanced = container.querySelector('[data-testid="chat-usage-entry"]')!;
    expect(advanced.querySelector("[data-context-ring]")).not.toBeNull();
    expect(advanced.textContent).toContain('chat.usage.contextShort:{"value":"50%"}');
  });

  it("the composer's context ring opens Details instead of the usage dialog (UI-16)", async () => {
    const onOpenDetails = vi.fn();
    container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);
    await act(async () => { root.render(createElement(ChatUsageEntry, { bot, instances: [] as any, compact: true, onOpenDetails })); });
    await act(async () => { container.querySelector<HTMLButtonElement>("[data-context-chip]")!.click(); });
    expect(onOpenDetails).toHaveBeenCalledOnce();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it("Advanced on: Context & usage with the context-used line and its explanation", async () => {
    const dialog = await open(true);
    expect(dialog.querySelector("h2")!.textContent).toBe("chat.usage.details.title");
    expect(dialog.textContent).toContain('chat.usage.contextUsed:{"percent":"50"}');
    expect(dialog.textContent).toContain("chat.usage.contextUsedNote");
    expect(dialog.textContent).toContain("chat.usage.details.contextOccupancy");
  });
});
