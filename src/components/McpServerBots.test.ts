// @vitest-environment happy-dom
// Adding an MCP server offers the choice of bots in the same step, with none
// chosen, and a saved server shows and changes which bots have it.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setLocale } from "@/lib/i18n";

const fixture = vi.hoisted(() => ({ api: vi.fn(), dispatch: vi.fn(), bots: [] as unknown[], servers: [] as unknown[] }));
vi.mock("@/state/store", () => ({
  api: fixture.api,
  useStore: () => ({ state: { config: null, bots: fixture.bots }, dispatch: fixture.dispatch }),
}));

import { McpServersPanel } from "./McpServersPanel";

let host: HTMLDivElement;
let root: Root;
const settle = () => act(async () => { for (let turn = 0; turn < 5; turn += 1) await Promise.resolve(); });
const button = (label: string) => [...host.querySelectorAll("button")].find((element) => element.textContent?.trim() === label)!;
const press = async (element: HTMLElement) => { await act(async () => element.click()); await settle(); };
const fill = (element: HTMLInputElement | HTMLTextAreaElement, value: string) => act(async () => {
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), "value")!.set!.call(element, value);
  element.dispatchEvent(new Event("input", { bubbles: true }));
});
const ticks = () => [...host.querySelectorAll<HTMLLabelElement>("[data-mcp-bot-picker] label")]
  .map((label) => [label.textContent, label.querySelector("input")!.checked]);
const tick = (name: string) => press([...host.querySelectorAll<HTMLLabelElement>("[data-mcp-bot-picker] label")]
  .find((label) => label.textContent === name)!.querySelector("input")!);
const posted = (path: string) => fixture.api.mock.calls.filter(([to, init]) => to === path && init?.method === "POST").map(([, init]) => JSON.parse(init.body));
const access = (server: string) => host.querySelector<HTMLElement>(`[data-mcp-server-bots="${server}"]`)!;

async function open() {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(createElement(McpServersPanel)));
  await settle();
}

beforeEach(() => {
  vi.clearAllMocks();
  setLocale("en");
  fixture.servers = [{ name: "notes", command: "npx", args: [], envKeys: [], enabled: true }];
  fixture.bots = [
    { id: "ada", name: "Ada", mcpServers: ["notes"] },
    { id: "bea", name: "Bea", mcpServers: ["docs"] },
    { id: "cy", name: "Cy", busy: true },
    { id: "old", name: "Archived", hidden: true, mcpServers: [] },
  ];
  fixture.api.mockImplementation((path: string) => path.startsWith("/api/mcp/servers")
    ? Promise.resolve({ servers: fixture.servers, added: ["docs"] }) : Promise.reject(new Error(`unexpected ${path}`)));
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

describe("choosing bots while adding a server", () => {
  it("starts with no bot chosen, says what that means, and saves the bots that are ticked", async () => {
    await open();
    await press(button("Add server"));
    expect(ticks()).toEqual([["Ada", false], ["Bea", false], ["Cy", false]]);
    expect(host.textContent).toContain("No bot can use it until you choose.");
    const [name, command] = host.querySelectorAll<HTMLInputElement>('input:not([type="checkbox"])');
    await fill(name!, "docs");
    await fill(command!, "npx");
    await tick("Bea");
    await press(button("Save"));
    expect(posted("/api/mcp/servers")).toEqual([expect.objectContaining({ name: "docs", command: "npx", bots: ["bea"] })]);
    // The next server starts from nothing again.
    await press(button("Add server"));
    expect(ticks().some(([, checked]) => checked)).toBe(false);
  });

  it("offers the same choice for a server at an address and for pasted ones", async () => {
    await open();
    await press(button("Add server"));
    await press(button("Connect to a URL"));
    expect(ticks()).toHaveLength(3);
    await press(button("Cancel"));
    await press(button("Paste config"));
    expect(ticks()).toHaveLength(3);
    await fill(host.querySelector("textarea")!, '{"docs":{"url":"https://mcp.example.com/mcp"}}');
    await press(button("Choose all"));
    expect(button("Choose all")).toBeUndefined();
    await press(button("Add servers"));
    expect(posted("/api/mcp/servers/import")).toEqual([expect.objectContaining({ bots: ["ada", "bea", "cy"] })]);
  });

  it("sends only bots that are still on offer", async () => {
    await open();
    await press(button("Add server"));
    const [name, command] = host.querySelectorAll<HTMLInputElement>('input:not([type="checkbox"])');
    await fill(name!, "docs");
    await fill(command!, "npx");
    await tick("Ada");
    await tick("Bea");
    fixture.bots = fixture.bots.filter((bot) => (bot as { id: string }).id !== "ada");
    // Any change to the form shows the bots as they are now.
    await fill(command!, "node");
    expect(ticks()).toEqual([["Bea", true], ["Cy", false]]);
    await press(button("Save"));
    expect(posted("/api/mcp/servers")).toEqual([expect.objectContaining({ bots: ["bea"] })]);
  });

  it("keeps the form and the choice when the server refuses", async () => {
    await open();
    await press(button("Add server"));
    const [name, command] = host.querySelectorAll<HTMLInputElement>('input:not([type="checkbox"])');
    await fill(name!, "docs");
    await fill(command!, "npx");
    await tick("Ada");
    fixture.api.mockRejectedValueOnce(new Error("Not now."));
    await press(button("Save"));
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("Not now.");
    expect(ticks()[0]).toEqual(["Ada", true]);
  });
});

describe("the bots of a saved server", () => {
  it("names the bots that have it and changes one bot's list without touching its other servers", async () => {
    await open();
    expect(access("notes").textContent).toContain("Chosen bots: Ada");
    await press(button("Choose bots"));
    const switches = [...access("notes").querySelectorAll<HTMLButtonElement>('[role="switch"]')];
    expect(switches.map((item) => [item.getAttribute("aria-label"), item.getAttribute("aria-checked"), item.disabled])).toEqual([
      ["Let Ada use notes", "true", false], ["Let Bea use notes", "false", false], ["Let Cy use notes", "false", true],
    ]);
    expect(access("notes").textContent).toContain("Wait until this bot finishes all active tasks");
    await press(switches[1]!);
    await press(switches[0]!);
    expect(fixture.dispatch.mock.calls).toEqual([
      [{ type: "updateBot", botId: "bea", patch: { mcpServers: ["docs", "notes"] } }],
      [{ type: "updateBot", botId: "ada", patch: { mcpServers: [] } }],
    ]);
  });

  it("says when no bot has it, and never hides an archived bot that does", async () => {
    fixture.bots = [{ id: "ada", name: "Ada" }];
    await open();
    expect(access("notes").textContent).toContain("No bot is chosen yet, so none can use this.");
    await act(async () => root.unmount());
    host.remove();
    fixture.bots = [{ id: "ada", name: "Ada" }, { id: "old", name: "Archived", hidden: true, mcpServers: ["notes"] }];
    await open();
    expect(access("notes").textContent).toContain("Chosen bots: Archived");
  });
});
