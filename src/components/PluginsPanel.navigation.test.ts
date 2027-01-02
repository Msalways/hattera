import { Children, createElement, isValidElement, type DependencyList, type EffectCallback, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot, InstanceInfo } from "@/state/store";
import { api } from "@/state/store";
import * as stubbedStore from "@/state/store";

// PluginsPanel's own state, seeded by call order: effects never run under
// server rendering, so the catalog is put in place the way a finished fetch
// would leave it. Indexes outside the map keep their initial values.
const fixture = vi.hoisted(() => ({
  surface: "apps" as "apps" | "mcp",
  dispatch: vi.fn(),
  bots: [] as unknown[],
  instances: [] as unknown[],
  servers: [] as unknown[],
  overrides: new Map<number, unknown>(),
  index: 0,
  counting: false,
  effects: [] as Array<{ effect: EffectCallback; deps?: DependencyList }>,
}));
vi.mock("react", async (original) => {
  const react = await original<typeof import("react")>();
  return {
    ...react,
    useEffect: (effect: EffectCallback, deps?: DependencyList) => { fixture.effects.push({ effect, deps }); },
    useState: (initial: unknown) => {
      if (!fixture.counting) return react.useState(initial);
      const index = fixture.index++;
      const seeded = fixture.overrides.has(index) ? fixture.overrides.get(index) : typeof initial === "function" ? (initial as () => unknown)() : initial;
      return [seeded, (value: unknown) => {
        const current = fixture.overrides.has(index) ? fixture.overrides.get(index) : seeded;
        fixture.overrides.set(index, typeof value === "function" ? (value as (current: unknown) => unknown)(current) : value);
      }];
    },
  };
});
vi.mock("@/state/store", () => ({
  api: vi.fn(() => new Promise(() => {})),
  useStore: () => ({
    state: { pluginsSurface: fixture.surface, bots: fixture.bots, instances: fixture.instances },
    dispatch: fixture.dispatch,
  }),
}));
vi.mock("@/state/app-store", async (original) => ({
  ...(await original<typeof import("@/state/app-store")>()),
  ...(await import("@/testing/store-hooks")).storeHooksFrom(() => stubbedStore.useStore()),
}));
vi.mock("./McpServersPanel", () => ({
  McpServersPanel: ({ embedded, hidden }: { embedded?: boolean; hidden?: ReadonlySet<string> }) =>
    createElement("div", { "data-embedded": String(Boolean(embedded)), "data-hidden": [...(hidden ?? [])].join(" ") }, "MCP inventory"),
}));
vi.mock("@/lib/use-mcp-connections", async (original) => ({
  ...(await original<typeof import("@/lib/use-mcp-connections")>()),
  useMcpConnections: () => ({ servers: fixture.servers, busy: null, signingIn: null, probe: {}, appError: null, error: null, load: vi.fn() }),
}));
vi.mock("./Avatar", () => ({ BotAvatar: ({ bot }: { bot: Bot }) => createElement("span", { "data-avatar": bot.id }) }));
import { DIRECT_APPS } from "@/lib/direct-apps";
import { APPS_PREVIEW_COUNT, PluginsPanel, USED_BY_AVATAR_SIZE, botsUsingService } from "./PluginsPanel";
import { FACE_BOX } from "./cursor-face-data";
import { MASCOT_BODIES } from "../../shared/mascot-bodies";

const CARDS = 0;
const CONFIGURED = 3;
const STATUS = 6;
const PHASE = 13;
const CATEGORY = 18;
const THROUGH_COMPOSIO = 20;

type Node = ReactElement<{ children?: ReactNode; "aria-pressed"?: boolean; "data-apps-filter"?: string; onClick?: () => void; [key: string]: unknown }>;
function nodes(value: ReactNode): Node[] {
  return Children.toArray(value).flatMap((child) => {
    if (!isValidElement(child)) return [];
    const node = child as Node;
    return [node, ...nodes(node.props.children)];
  });
}
function render() {
  let tree!: ReturnType<typeof PluginsPanel>;
  function Capture() {
    fixture.index = 0;
    fixture.counting = true;
    try { tree = PluginsPanel(); } finally { fixture.counting = false; }
    return tree;
  }
  const html = renderToStaticMarkup(createElement(Capture));
  return { html, nodes: nodes(tree) };
}
const chip = (tree: Node[], id: string) => tree.find((node) => node.props["data-apps-filter"] === id)!;
const card = (slug: string) => ({ slug, label: slug[0]!.toUpperCase() + slug.slice(1), blurb: `${slug} things`, logo: null, domain: null });
const claude = { instanceId: "claude", capabilities: { composioMcp: true } } as unknown as InstanceInfo;
const bot = (id: string, extra: Partial<Bot> = {}) => ({ id, name: id, hidden: false, modelSelection: { instanceId: "claude", model: "m" }, ...extra }) as unknown as Bot;

beforeEach(() => {
  vi.stubGlobal("window", {});
  fixture.surface = "apps";
  fixture.dispatch.mockReset();
  fixture.effects = [];
  fixture.bots = [];
  fixture.servers = [];
  fixture.instances = [];
  fixture.overrides = new Map<number, unknown>([
    [CARDS, [card("gmail"), card("slack"), card("notion")]],
    [CONFIGURED, true],
    [STATUS, { slack: { connected: true, accounts: [{ id: "ca_1", status: "ACTIVE" }] } }],
    [PHASE, "ready"],
  ]);
});
afterEach(() => vi.unstubAllGlobals());

describe("Apps pop-up", () => {
  const direct = (slug: string, extra = {}) => {
    const app = DIRECT_APPS.find((candidate) => candidate.slug === slug)!;
    return { name: slug, type: "http", url: app.url, headerKeys: [], enabled: true, auth: "signed-in", ...extra };
  };
  const tiles = (html: string) => [...html.matchAll(/data-app-tile="([^"]*)"( data-direct-app)?/g)].map(([, slug, here]) => `${slug}${here ? " directly" : ""}`);

  it("connects every direct app inside the apps grid without a Composio key or MCP detour", () => {
    fixture.overrides.set(CARDS, [card("discord"), card("gmail"), card("trello")]);
    fixture.overrides.set(CONFIGURED, false);
    fixture.overrides.set(STATUS, {});
    const { html } = render();
    for (const app of DIRECT_APPS) expect(html).toMatch(new RegExp(`aria-label="Connect ${app.label.replace(/[()]/g, "\\$&")}"(?![^>]* disabled="")`));
    // they come first, and what needs a key is still there
    expect(tiles(html).slice(-2)).toEqual(["discord", "trello"]);
    expect(tiles(html).slice(0, -2).every((tile) => tile.endsWith(" directly"))).toBe(true);
    expect(html).not.toContain("Use Composio for this app");
    expect(fixture.dispatch).not.toHaveBeenCalled();
  });
  it("shows them even when the marketplace did not answer", () => {
    fixture.overrides.set(CARDS, null);
    // Slack is connected through the marketplace and keeps that card
    expect(tiles(render().html)).toEqual(["slack", ...DIRECT_APPS.filter((app) => app.slug !== "slack").map((app) => `${app.slug} directly`)]);
  });
  it("counts an app once, whichever way it is connected, and lists its server once", () => {
    fixture.servers = [direct("whop"), direct("notion", { name: "notes" }), { name: "docs", type: "http", url: "https://mcp.example.com/mcp", headerKeys: [], enabled: true }];
    fixture.overrides.set(STATUS, { slack: { connected: true, accounts: [{ id: "ca_1", status: "ACTIVE" }] }, notion: { connected: true, accounts: [{ id: "ca_2", status: "ACTIVE" }] } });
    const { html } = render();
    expect(html).toContain("3 connected");
    // the Composio card does not speak for the person's own Notion server, so the list does
    expect(html).toContain('data-hidden="whop"');
  });
  it("keeps the Composio card of an app that is connected through it, and offers that way where it is set up", () => {
    fixture.overrides.set(CARDS, [card("notion"), card("linear")]);
    fixture.overrides.set(STATUS, { notion: { connected: true, accounts: [{ id: "ca_2", status: "ACTIVE" }] } });
    const { html } = render();
    expect(tiles(html)).toContain("notion");
    expect(tiles(html)).toContain("linear directly");
    // only Linear: the marketplace does not have the others here
    expect(html.match(/Use Composio for this app/g)).toHaveLength(tiles(html).filter((tile) => tile.startsWith("linear")).length);
    fixture.overrides.set(THROUGH_COMPOSIO, ["linear"]);
    expect(tiles(render().html)).toContain("linear");
  });
  it("keeps a safe explicit authorization link and reopens without creating another account", async () => {
    const url = "https://auth.example.test/flow";
    fixture.overrides.set(STATUS, { gmail: { connected: false, pending: true } });
    fixture.overrides.set(8, { gmail: { url, createdAt: Date.now() } });
    const page = { opener: {}, closed: false, location: { replace: vi.fn() }, close: vi.fn() };
    const open = vi.fn(() => page);
    vi.stubGlobal("window", { open });
    const { nodes: tree } = render();
    const link = tree.find((node) => node.type === "a" && node.props.href === url)!;
    expect(link.props.target).toBe("_blank");
    expect(link.props.rel).toBe("noopener noreferrer");
    const tile = tree.find((node) => node.props["data-app-tile"] === "gmail")!;
    const button = nodes(tile).find((node) => node.type === "button")!;
    vi.mocked(api).mockClear();
    button.props.onClick!();
    expect(open).toHaveBeenCalledWith("", "_blank");
    expect(page.opener).toBeNull();
    await Promise.resolve();
    expect(page.location.replace).toHaveBeenCalledWith(url);
    expect(api).not.toHaveBeenCalled();
    expect(page.close).not.toHaveBeenCalled();
  });

  it("reserves before requesting authorization and closes its blank when the panel closes", async () => {
    fixture.overrides.set(THROUGH_COMPOSIO, ["gmail"]);
    fixture.overrides.set(9, "gmail");
    fixture.overrides.set(10, "work");
    let resolve!: (value: unknown) => void;
    vi.mocked(api).mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
    const page = { opener: {}, closed: false, location: { replace: vi.fn() }, close: vi.fn() };
    const open = vi.fn(() => page);
    vi.stubGlobal("window", { open });
    const { nodes: tree } = render();
    const form = tree.find((node) => node.type === "form")!;
    (form.props.onSubmit as (event: { preventDefault(): void }) => void)({ preventDefault() {} });
    expect(open).toHaveBeenCalledWith("", "_blank");
    expect(open.mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(api).mock.invocationCallOrder.at(-1)!);
    const cleanup = fixture.effects.find(({ deps }) => deps?.length === 0)!.effect();
    if (typeof cleanup === "function") cleanup();
    expect(page.close).toHaveBeenCalledOnce();
    resolve({ url: "https://auth.example.test/late" });
    await Promise.resolve();
    expect(page.location.replace).not.toHaveBeenCalled();
  });

  it("renews an expired retained link without reusing its occupied account alias", async () => {
    fixture.overrides.set(STATUS, { gmail: { connected: false, pending: true, status: "INITIALIZING", accounts: [{ id: "ca_old", alias: "work", status: "INITIALIZING" }] } });
    fixture.overrides.set(8, { gmail: { url: "https://auth.example.test/old", createdAt: Date.now() - 600_000 } });
    vi.mocked(api).mockClear();
    vi.mocked(api).mockImplementationOnce(async (_path, request) => {
      if (request?.body) throw new Error("That account alias is already in use");
      return { url: "https://auth.example.test/new" };
    });
    const page = { opener: {}, closed: false, location: { replace: vi.fn() }, close: vi.fn() };
    vi.stubGlobal("window", { open: () => page });
    const { nodes: tree } = render();
    expect(tree.some((node) => node.type === "a" && node.props.href === "https://auth.example.test/old")).toBe(false);
    const tile = tree.find((node) => node.props["data-app-tile"] === "gmail")!;
    nodes(tile).find((node) => node.type === "button")!.props.onClick!();
    expect(api).toHaveBeenCalledWith("/api/connectors/gmail/authorize", { method: "POST" });
    await Promise.resolve();
    expect(page.location.replace).toHaveBeenCalledWith("https://auth.example.test/new");
    const cleanup = fixture.effects.find(({ deps }) => deps?.length === 0)!.effect();
    if (typeof cleanup === "function") cleanup();
  });

  it("retries an INITIALIZING account after reload instead of polling without a usable link", async () => {
    fixture.overrides.set(STATUS, { gmail: { connected: false, pending: true, status: "INITIALIZING", accounts: [{ id: "ca_abandoned", alias: "work", status: "INITIALIZING" }] } });
    vi.mocked(api).mockClear();
    vi.mocked(api).mockResolvedValueOnce({ url: "https://auth.example.test/retry" });
    const page = { opener: {}, closed: false, location: { replace: vi.fn() }, close: vi.fn() };
    vi.stubGlobal("window", { open: () => page });
    const { nodes: tree } = render();
    const tile = tree.find((node) => node.props["data-app-tile"] === "gmail")!;
    nodes(tile).find((node) => node.type === "button")!.props.onClick!();
    expect(api).toHaveBeenCalledWith("/api/connectors/gmail/authorize", { method: "POST" });
    await Promise.resolve();
    expect(page.location.replace).toHaveBeenCalledWith("https://auth.example.test/retry");
    const cleanup = fixture.effects.find(({ deps }) => deps?.length === 0)!.effect();
    if (typeof cleanup === "function") cleanup();
  });

  it("shows the required alias form for mixed active and unfinished accounts", async () => {
    fixture.overrides.set(STATUS, { gmail: { connected: true, pending: true, status: "ACTIVE", accounts: [
      { id: "ca_active", alias: "work", status: "ACTIVE" },
      { id: "ca_abandoned", status: "INITIALIZING" },
    ] } });
    vi.mocked(api).mockClear();
    vi.mocked(api).mockRejectedValueOnce(new Error("Add an account alias so the existing connection is not replaced"));
    const page = { opener: {}, closed: false, location: { replace: vi.fn() }, close: vi.fn() };
    vi.stubGlobal("window", { open: () => page });
    const initial = render();
    const tile = initial.nodes.find((node) => node.props["data-app-tile"] === "gmail")!;
    nodes(tile).find((node) => node.type === "button")!.props.onClick!();
    await Promise.resolve();
    const recovered = render();
    const recoveredTile = recovered.nodes.find((node) => node.props["data-app-tile"] === "gmail")!;
    expect(nodes(recoveredTile).some((node) => node.type === "form")).toBe(true);
    expect(recovered.html).toContain('aria-label="Label for another Gmail account"');
    expect(page.close).toHaveBeenCalledOnce();
    expect(page.location.replace).not.toHaveBeenCalled();
  });

  it("focuses and wraps through visible controls in a narrow window", () => {
    let active: Control;
    const focusElement = (element: Control) => { active = element; };
    class Control {
      constructor(readonly input = false, public visible = true) {}
      focus = vi.fn(() => focusElement(this));
      getClientRects = () => this.visible ? [{}] : [];
      matches = (selector: string) => selector === "input" && this.input;
    }
    const hiddenDesktopSearch = new Control(true, false);
    const first = new Control();
    const mobileSearch = new Control(true);
    const last = new Control();
    const opener = new Control();
    active = opener;
    const pane = Object.assign(new Control(), {
      querySelectorAll: () => [hiddenDesktopSearch, first, mobileSearch, last],
    });
    const listeners = new Map<string, (event: KeyboardEvent) => void>();
    vi.stubGlobal("HTMLElement", Control);
    vi.stubGlobal("document", { get activeElement() { return active; } });
    vi.stubGlobal("window", {
      addEventListener: (name: string, listener: (event: KeyboardEvent) => void) => listeners.set(name, listener),
      removeEventListener: (name: string) => listeners.delete(name),
    });
    const { nodes: tree } = render();
    const dialog = tree.find((node) => node.props.role === "dialog")!;
    (dialog.props.ref as { current: unknown }).current = pane;
    const cleanup = fixture.effects.find(({ deps }) => deps?.length === 1 && deps[0] === fixture.dispatch)!.effect();
    expect(mobileSearch.focus).toHaveBeenCalledOnce();
    expect(hiddenDesktopSearch.focus).not.toHaveBeenCalled();

    const tab = (shiftKey = false) => {
      const event = { key: "Tab", shiftKey, preventDefault: vi.fn() };
      listeners.get("keydown")!(event as unknown as KeyboardEvent);
      return event;
    };
    active = last;
    expect(tab().preventDefault).toHaveBeenCalledOnce();
    expect(active).toBe(first);
    expect(tab(true).preventDefault).toHaveBeenCalledOnce();
    expect(active).toBe(last);

    // A resize can hide whichever search previously held focus.
    active = hiddenDesktopSearch;
    expect(tab().preventDefault).toHaveBeenCalledOnce();
    expect(active).toBe(first);
    expect(hiddenDesktopSearch.focus).not.toHaveBeenCalled();
    if (typeof cleanup === "function") cleanup();
    expect(active).toBe(opener);
  });

  it("is titled Apps and shows app tiles and the MCP servers section on one view", () => {
    const { html } = render();
    expect(html).toContain(">Apps</h2>");
    expect(html).toContain("Connect an app or your own MCP server once, and every bot can use it. You can limit it to some bots.");
    expect(html).toContain("glass-surface");
    expect(html).toContain("@container");
    // rows in two columns, one when the pop-up is narrow
    expect(html).toContain("grid grid-cols-1 items-start gap-x-6 gap-y-1 @xl:grid-cols-2");
    for (const slug of ["gmail", "slack", "notion"]) expect(html).toContain(`data-app-tile="${slug}"`);
    // the connected app leads the grid
    expect(html.indexOf('data-app-tile="slack"')).toBeLessThan(html.indexOf('data-app-tile="gmail"'));
    expect(html).toContain("MCP inventory");
    expect(html).toContain('data-embedded="true"');
    // no separate MCP tab any more
    expect(html).not.toContain('role="tab"');
  });

  it("filters with chips, keeping the MCP chip on the store's surface", () => {
    const initial = render();
    expect(chip(initial.nodes, "all").props["aria-pressed"]).toBe(true);
    chip(initial.nodes, "mcp").props.onClick!();
    expect(fixture.dispatch).toHaveBeenLastCalledWith({ type: "togglePlugins", open: true, surface: "mcp" });

    fixture.surface = "mcp";
    const mcp = render();
    expect(chip(mcp.nodes, "mcp").props["aria-pressed"]).toBe(true);
    expect(mcp.html).toContain("MCP inventory");
    expect(mcp.html).not.toContain("data-app-tile");
    chip(mcp.nodes, "connected").props.onClick!();
    expect(fixture.dispatch).toHaveBeenLastCalledWith({ type: "togglePlugins", open: true, surface: "apps" });
  });

  it("drops a selected category when a filter is chosen, so the MCP section comes back", () => {
    fixture.overrides.set(CATEGORY, "Design");
    expect(render().html).not.toContain("MCP inventory");
    chip(render().nodes, "mcp").props.onClick!();
    expect(fixture.overrides.get(CATEGORY)).toBeNull();
    expect(render().html).toContain("MCP inventory");
  });

  it("shows only connected apps, and no MCP section, under Connected", () => {
    fixture.overrides.set(16, "connected");
    const { html, nodes: tree } = render();
    expect(chip(tree, "connected").props["aria-pressed"]).toBe(true);
    expect(html).toContain('data-app-tile="slack"');
    expect(html).not.toContain('data-app-tile="gmail"');
    expect(html).not.toContain("MCP inventory");
    expect(html).toContain("1 connected");
  });

  it("groups the catalog into connected apps, category previews and every app, with a View all per section", () => {
    const categorized = (slug: string, category: string) => ({ ...card(slug), categories: [category] });
    fixture.overrides.set(CARDS, [
      categorized("slack", "Communication"),
      categorized("gmail", "Communication"),
      categorized("chat", "Communication"),
      ...Array.from({ length: 5 }, (_, index) => categorized(`doc${index}`, "Productivity")),
      categorized("figma", "Design"),
      categorized("sketch", "Design"),
      categorized("canvas", "Design"),
      ...["Files", "Finance", "Social", "Analytics"].map((category) => categorized(category.toLowerCase(), category)),
    ]);
    const { html, nodes: tree } = render();
    const headings = [...html.matchAll(/<h3 id="[^"]*"[^>]*>([^<]*)/g)].map((match) => match[1]);
    expect(headings).toEqual(["Connected", "Productivity", "Developer tools", "Communication", "All apps"]);
    // the five most used categories as pills, the rest under More
    expect(tree.filter((node) => node.props["data-apps-category"]).map((node) => node.props["data-apps-category"])).toEqual(["Productivity", "Developer tools", "Communication", "Design", "Files"]);
    expect(html).toContain('aria-label="More categories"');
    // a category pill narrows the list to it and drops the sections
    tree.find((node) => node.props["data-apps-category"] === "Design")!.props.onClick!();
    const design = render();
    expect(design.html.match(/data-app-tile="[^"]*"/g)).toEqual(['data-app-tile="figma"', 'data-app-tile="sketch"', 'data-app-tile="canvas"']);
    expect([...design.html.matchAll(/<h3 id="[^"]*"[^>]*>([^<]*)/g)].map((match) => match[1])).toEqual(["Design"]);
    expect(chip(design.nodes, "all").props["aria-pressed"]).toBe(false);
    expect(design.nodes.find((node) => node.props["data-apps-category"] === "Design")!.props["aria-pressed"]).toBe(true);
    // View all on a category preview opens that category
    fixture.overrides.set(CATEGORY, null);
    const again = render();
    // only a section with more than it previews offers View all
    expect(again.html.match(/>View all</g)).toHaveLength(1);
    const sections = again.nodes.filter((node) => node.props.viewAll);
    expect(sections.map((node) => node.props.title)).toEqual(["Productivity"]);
    (sections[0]!.props.viewAll as { onClick: () => void }).onClick();
    expect(fixture.overrides.get(CATEGORY)).toBe("Productivity");
  });

  it("pairs the search with an MCP servers pill and puts the connected count, with app icons, in the header", () => {
    const { html, nodes: tree } = render();
    expect(chip(tree, "mcp").props["aria-pressed"]).toBe(false);
    const indicator = chip(tree, "connected");
    expect(indicator.props["aria-pressed"]).toBe(false);
    expect(html).toContain("1 connected");
    indicator.props.onClick!();
    expect(fixture.overrides.get(16)).toBe("connected");
  });

  it("caps the unsearched catalog so the MCP servers stay a short scroll away", () => {
    fixture.overrides.set(STATUS, {});
    fixture.overrides.set(CARDS, Array.from({ length: APPS_PREVIEW_COUNT + 5 }, (_, index) => card(`app${index}`)));
    const { html } = render();
    expect(html.slice(html.indexOf('id="apps-grid-title"')).match(/data-app-tile=/g)).toHaveLength(APPS_PREVIEW_COUNT);
    expect(html).toContain(`Show all ${APPS_PREVIEW_COUNT + 5 + DIRECT_APPS.length} apps`);
  });

  it("keeps the per-bot banner, stale notice and self-host key link reachable", () => {
    fixture.instances = [claude];
    fixture.bots = [bot("scout", { composio: false })];
    fixture.overrides.set(7, true); // stale
    let { html } = render();
    expect(html).toContain("Showing what was connected last time");
    fixture.overrides.set(7, false);
    ({ html } = render());
    expect(html).toContain("Not every bot can use these apps.");
    expect(html).toContain("Allow scout");
  });

  it("names the bots that use a connected app", () => {
    fixture.instances = [claude];
    fixture.bots = [bot("scout"), bot("quiet", { composio: false }), bot("narrow", { connectorTools: { gmail: { tools: "*" } } })];
    const { html } = render();
    expect(html).toContain('aria-label="Used by scout"');
    expect(botsUsingService(fixture.bots as Bot[], fixture.instances as InstanceInfo[], "gmail").map((entry) => entry.id)).toEqual(["scout", "narrow"]);
  });

  it("keeps each bot's avatar inside its round ring, whatever its shape", () => {
    fixture.instances = [claude];
    fixture.bots = [
      bot("scout"),
      bot("arrow", { mascotBody: "cursor" }),
      bot("photo", { avatarUrl: "/api/attachments/photo.webp", avatarCrop: "square" }),
    ];
    const { nodes: tree } = render();
    const rings = tree.filter((node) => node.props["data-used-by-avatar"] !== undefined);
    expect(rings.map((ring) => ring.props["data-used-by-avatar"])).toEqual(["scout", "arrow", "photo"]);
    for (const ring of rings) {
      // a fixed disc that clips, with the avatar centred in it
      expect(String(ring.props.className).split(" ")).toEqual(expect.arrayContaining([
        "flex", "size-5", "shrink-0", "items-center", "justify-center", "overflow-hidden", "rounded-full", "bg-menu", "ring-2", "ring-menu",
      ]));
      const avatar = Children.only(ring.props.children) as Node;
      expect(avatar.props.size).toBe(USED_BY_AVATAR_SIZE);
    }
  });

  it("draws them small enough that no mascot body reaches the ring", () => {
    // CursorAvatar's viewBox is the face box plus 15 units on every side.
    const box = FACE_BOX + 30;
    const centre = FACE_BOX / 2;
    for (const body of Object.values(MASCOT_BODIES)) {
      const d = body.body.match(/ d="([^"]+)"/)![1]!;
      // Absolute moves and cubics only, so the numbers pair up as points.
      expect(d.replace(/[-\d.\s]/g, ""), body.id).toMatch(/^[MCZ]+$/);
      const [x, y, scale] = body.fit.match(/-?\d*\.?\d+/g)!.map(Number) as [number, number, number];
      const numbers = d.match(/-?\d*\.?\d+/g)!.map(Number);
      // A cubic stays inside its control points' hull, and distance from the
      // centre is convex, so the farthest control point bounds the outline.
      let reach = 0;
      for (let i = 0; i + 1 < numbers.length; i += 2) {
        reach = Math.max(reach, Math.hypot(x + numbers[i]! * scale - centre, y + numbers[i + 1]! * scale - centre));
      }
      // inside a size-5 ring: a 10px radius
      expect((reach / box) * USED_BY_AVATAR_SIZE, body.id).toBeLessThan(10);
    }
  });
});
