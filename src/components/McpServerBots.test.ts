// @vitest-environment happy-dom
// Adding an MCP server offers the choice of bots in the same step, with every bot
// ticked, and a saved server shows and changes which bots have it.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setLocale } from "@/lib/i18n";

const fixture = vi.hoisted(() => ({ api: vi.fn(), dispatch: vi.fn(), bots: [] as unknown[], servers: [] as unknown[] }));
vi.mock("@/state/store", () => ({
  api: fixture.api,
  useStore: () => ({ state: { config: null, bots: fixture.bots }, dispatch: fixture.dispatch }),
}));

import { serveFromApi } from "@/testing/fake-api";
import { McpServersPanel } from "./McpServersPanel";

let host: HTMLDivElement;
let root: Root;
const settle = () => act(async () => { for (let turn = 0; turn < 3; turn += 1) await new Promise((done) => setTimeout(done, 0)); });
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
  serveFromApi(fixture.api);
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
  it("gives a server to every bot, also later ones, unless some are left out", async () => {
    await open();
    await press(button("Add server"));
    expect(ticks()).toEqual([["Ada", true], ["Bea", true], ["Cy", true], ["Bots you add later", true]]);
    expect(host.textContent).toContain("Every bot can use it, also the ones you add later.");
    const [name, command] = host.querySelectorAll<HTMLInputElement>('input:not([type="checkbox"])');
    await fill(name!, "docs");
    await fill(command!, "npx");
    await tick("Ada");
    await tick("Cy");
    await press(button("Save"));
    expect(posted("/api/mcp/servers")).toEqual([expect.objectContaining({ name: "docs", command: "npx", bots: ["bea"], newBots: true })]);
    // The next server starts with every bot again, and nothing has to be chosen.
    await press(button("Add server"));
    const [second, run] = host.querySelectorAll<HTMLInputElement>('input:not([type="checkbox"])');
    await fill(second!, "more");
    await fill(run!, "npx");
    await press(button("Save"));
    expect(posted("/api/mcp/servers")[1]).toMatchObject({ name: "more", bots: "all" });
    // Every bot of now, and none of later.
    await press(button("Add server"));
    const [third, start] = host.querySelectorAll<HTMLInputElement>('input:not([type="checkbox"])');
    await fill(third!, "last");
    await fill(start!, "npx");
    await tick("Bots you add later");
    await press(button("Save"));
    expect(posted("/api/mcp/servers")[2]).toMatchObject({ bots: ["ada", "bea", "cy"], newBots: false });
  });

  it("offers the same choice for a server at an address and for pasted ones", async () => {
    await open();
    await press(button("Add server"));
    await press(button("Connect to a URL"));
    expect(ticks()).toHaveLength(4);
    await press(button("Cancel"));
    await press(button("Paste config"));
    expect(ticks()).toHaveLength(4);
    await fill(host.querySelector("textarea")!, '{"docs":{"url":"https://mcp.example.com/mcp"}}');
    expect(button("Choose all")).toBeUndefined();
    await tick("Ada");
    await press(button("Choose all"));
    await press(button("Add servers"));
    expect(posted("/api/mcp/servers/import")).toEqual([expect.objectContaining({ bots: "all" })]);
  });

  it("sends only bots that are still on offer", async () => {
    await open();
    await press(button("Add server"));
    const [name, command] = host.querySelectorAll<HTMLInputElement>('input:not([type="checkbox"])');
    await fill(name!, "docs");
    await fill(command!, "npx");
    await tick("Cy");
    fixture.bots = fixture.bots.filter((bot) => (bot as { id: string }).id !== "ada");
    // Any change to the form shows the bots as they are now.
    await fill(command!, "node");
    expect(ticks()).toEqual([["Bea", true], ["Cy", false], ["Bots you add later", true]]);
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
    expect(ticks().slice(0, 2)).toEqual([["Ada", false], ["Bea", true]]);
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
      ["Let bots you add later use notes", "false", false],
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
    expect(access("notes").textContent).toContain("No bot can use this at the moment.");
    await act(async () => root.unmount());
    host.remove();
    fixture.bots = [{ id: "ada", name: "Ada" }, { id: "old", name: "Archived", hidden: true, mcpServers: ["notes"] }];
    await open();
    expect(access("notes").textContent).toContain("Chosen bots: Archived");
  });

  it("gives it to all at once, and then says so", async () => {
    fixture.bots = [{ id: "ada", name: "Ada", mcpServers: ["notes"] }, { id: "bea", name: "Bea", mcpServers: ["docs"] }, { id: "dot", name: "Dot" }];
    fixture.api.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === "/api/mcp/servers/notes" && init?.method === "PATCH") fixture.servers = [{ ...(fixture.servers[0] as object), ...JSON.parse(String(init.body)) }];
      return { servers: fixture.servers };
    });
    await open();
    await press(button("Choose bots"));
    await press(button("Choose all"));
    expect(fixture.dispatch.mock.calls.map(([action]) => [action.botId, action.patch.mcpServers])).toEqual([["bea", ["docs", "notes"]], ["dot", ["notes"]]]);
    await act(async () => root.unmount());
    host.remove();
    fixture.bots = [{ id: "ada", name: "Ada", mcpServers: ["notes"] }];
    await open();
    expect(fixture.servers).toEqual([expect.objectContaining({ newBots: true })]);
    expect(access("notes").textContent).toContain("Every bot can use this.");
  });

  it("does not say every bot while later ones are left out, and names them when only they or some others have it", async () => {
    const shows = async (bots: unknown[], newBots: boolean, text: string) => {
      fixture.bots = bots;
      fixture.servers = [{ name: "notes", command: "npx", args: [], envKeys: [], enabled: true, newBots }];
      await open();
      expect(access("notes").textContent).toContain(text);
      await act(async () => root.unmount());
      host.remove();
    };
    const [ada, bea] = [{ id: "ada", name: "Ada", mcpServers: ["notes"] }, { id: "bea", name: "Bea" }];
    await shows([ada], false, "Chosen bots: Ada");
    await shows([ada, bea], true, "Chosen bots: Ada, and the ones you add later");
    await shows([bea], true, "Only bots you add later can use this.");
    await open();
  });
});
