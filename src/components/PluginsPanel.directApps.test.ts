// @vitest-environment happy-dom
// The whole Apps page over invented answers: an app that connects directly, its
// server and whatever went wrong with them stay on screen, whichever part of the
// page is open and however many other apps are connected through Composio.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({ api: vi.fn(), runMcpSignIn: vi.fn() }));
vi.mock("@/state/store", () => ({
  api: fixture.api,
  useStore: () => ({ state: { config: null, bots: [], instances: [], pluginsSurface: "apps" }, dispatch: vi.fn() }),
}));
vi.mock("@/state/app-store", async (original) => ({
  ...(await original<typeof import("@/state/app-store")>()),
  ...(await import("@/testing/store-hooks")).storeHooksFrom(() => stubbedStore.useStore()),
}));
vi.mock("@/lib/mcp-sign-in", async (original) => ({ ...(await original<typeof import("@/lib/mcp-sign-in")>()), runMcpSignIn: fixture.runMcpSignIn }));
vi.mock("./Avatar", () => ({ BotAvatar: () => null }));

import { DIRECT_APPS } from "@/lib/direct-apps";
import { setLocale } from "@/lib/i18n";
import * as stubbedStore from "@/state/store";
import { serveFromApi } from "@/testing/fake-api";

const notion = DIRECT_APPS.find((app) => app.slug === "notion")!;
const server = (extra = {}) => ({ name: "notion", type: "http", url: notion.url, headerKeys: [] as string[], enabled: true, auth: "signed-in", ...extra });
const account = (id: string) => ({ connected: true, status: "ACTIVE", accounts: [{ id, status: "ACTIVE" }] });
const catalog = ["gmail", "slack", "googledrive", "googlecalendar", "notion"].map((slug) => ({ slug, label: slug, blurb: "", logo: null, domain: null, categories: ["Work"] }));

let host: HTMLDivElement;
let root: Root;
let list: Array<Record<string, unknown>>;
let services: Record<string, unknown>;
let inventory: Promise<void> | null;
let broken: string | null;

const settle = () => act(async () => { for (let turn = 0; turn < 5; turn += 1) await new Promise((done) => setTimeout(done, 0)); });
const open = async () => {
  // what is connected through Composio is remembered by the module: start afresh
  vi.resetModules();
  const { PluginsPanel } = await import("./PluginsPanel");
  await act(async () => root.render(createElement(PluginsPanel)));
  await settle();
};
const tiles = () => [...host.querySelectorAll<HTMLElement>('[data-app-tile="notion"]')];
const rows = () => host.querySelectorAll('[data-direct-app="notion"]').length;
const button = (inside: Element, label: string) => [...inside.querySelectorAll("button")].find((element) => element.textContent?.trim() === label);
const press = async (element: Element | null | undefined) => { await act(async () => (element as HTMLElement).click()); await settle(); };
const alerts = () => [...host.querySelectorAll('[role="alert"]')].map((element) => element.textContent ?? "");
const filter = (name: string) => host.querySelector(`[data-apps-filter="${name}"]`);

beforeEach(() => {
  setLocale("en");
  localStorage.clear();
  list = [];
  services = {};
  inventory = null;
  broken = null;
  serveFromApi(fixture.api);
  fixture.api.mockImplementation(async (path: string, init?: RequestInit) => {
    if (broken && path.endsWith(broken)) throw new Error("Synthetic failure");
    if (path === "/api/connectors/catalog") return { cards: catalog, source: "api", configured: true, mode: "self-hosted", setup: "ready" };
    if (path.startsWith("/api/connectors")) { await inventory; return { services }; }
    if (path === "/api/mcp/servers" && !init) return { servers: list };
    if (init?.method === "PATCH") { list = list.map((one) => ({ ...one, ...JSON.parse(String(init.body)) })); return { servers: list }; }
    if (path.endsWith("/test")) return { ok: false, error: "The server answered HTTP 403." };
    throw new Error(`unexpected ${init?.method ?? "GET"} ${path}`);
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

it("has the app on screen once more apps are connected than the page previews", async () => {
  services = Object.fromEntries(["gmail", "slack", "googledrive", "googlecalendar"].map((slug) => [slug, account(slug)]));
  list = [server()];
  await open();
  expect(filter("connected")?.textContent).toContain("5 connected");
  // as a card or as a row, and never as both
  expect(Math.min(tiles().length, 1) + rows()).toBe(1);
  await press(filter("connected"));
  expect(button(tiles()[0]!, "Disconnect")).toBeTruthy();
});

it("says that the servers could not be read where neither the list nor its error is shown", async () => {
  services = { gmail: account("one") };
  broken = "/mcp/servers";
  await open();
  await press(filter("connected"));
  expect(alerts().join()).toContain("Synthetic failure");
  broken = null;
  list = [server()];
  await press(button(host, "Retry"));
  expect(alerts()).toEqual([]);
  expect(tiles()).toHaveLength(1);
});

it("says that a sign-out failed after the app left the Connected filter", async () => {
  list = [server()];
  await open();
  await press(filter("connected"));
  broken = "/sign-out";
  await press(button(tiles()[0]!, "Disconnect"));
  expect(tiles()).toHaveLength(0);
  expect(alerts()).toEqual(["Notion: Synthetic failure"]);
});

it("drops a card's error with what caused it", async () => {
  list = [server({ enabled: false, auth: undefined, headerKeys: ["Authorization"] })];
  await open();
  await press(button(tiles()[0]!, "Connect"));
  expect(alerts()[0]).toContain("HTTP 403");
  list = [server({ auth: undefined, headerKeys: ["Authorization"] })];
  await press(host.querySelector('[aria-label="Refresh connection status"]'));
  expect(button(tiles()[0]!, "Disconnect")).toBeTruthy();
  expect(alerts()).toEqual([]);
});

it("lists a server the organization blocks, with its reason, beside the card", async () => {
  list = [server({ managedBy: "Acme" })];
  await open();
  expect(filter("connected")?.textContent).not.toContain("1 connected");
  expect(rows()).toBe(1);
});

it("does not offer a second connection before it knows of the first one", async () => {
  let known!: () => void;
  inventory = new Promise((resolve) => { known = resolve; });
  services = { notion: account("one") };
  await open();
  expect(tiles()[0]!.querySelector("button")!.disabled).toBe(true);
  // an app that only connects directly has nothing to wait for
  expect(host.querySelector<HTMLButtonElement>('[data-app-tile="todoist"] button')!.disabled).toBe(false);
  await act(async () => known());
  await settle();
  expect(tiles()[0]!.hasAttribute("data-direct-app")).toBe(false);
  expect(fixture.runMcpSignIn).not.toHaveBeenCalled();
});

it("keeps the card of a sign-in that is open when a Composio account turns up", async () => {
  fixture.runMcpSignIn.mockImplementation(() => new Promise(() => {}));
  list = [server({ enabled: false, auth: "needs-sign-in" })];
  await open();
  await press(button(tiles()[0]!, "Connect"));
  services = { notion: account("one") };
  await press(host.querySelector('[aria-label="Refresh connection status"]'));
  expect(button(tiles()[0]!, "Cancel")).toBeTruthy();
});
