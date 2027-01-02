// @vitest-environment happy-dom
// UI-53, screen 2: the AI providers. With one ready, "You are ready" lists
// only the ready ones and one "Add more providers" link. With none, the
// three quickest, the rest behind "See all providers", Continue off and
// "Skip for now" on. Every name on screen is the catalog's own (the fixture
// names below are made up, so a name typed into the component would show).
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";
import type { InstanceInfo } from "@/state/store";

const store = vi.hoisted(() => ({ request: vi.fn(), dispatch: vi.fn() }));
vi.mock("@/lib/api", async (importOriginal) => ({ ...await importOriginal<typeof import("@/lib/api")>(), request: store.request }));
vi.mock("@/components/Avatar", () => ({ MausAvatar: () => null }));
vi.mock("@/components/ProviderIcons", () => ({ InstanceProviderMark: () => null }));
vi.mock("@/components/EngineSetup", async () => {
  const { createElement: h } = await import("react");
  return { EngineSetup: ({ instance }: { instance: InstanceInfo }) => h("div", { "data-setup-for": instance.instanceId }) };
});
const { BotEditorStore, initialState } = await import("@/state/store");
const { ProvidersBeat } = await import("./ProvidersBeat");

const provider = (instanceId: string, displayName: string, extra: Partial<InstanceInfo> = {}): InstanceInfo => ({
  instanceId, driverKind: `kind-${instanceId}`, displayName, install: { docsUrl: "https://example.test" },
  snapshot: { state: "unavailable" }, models: { default: "m", options: [] }, ...extra,
});
const ready = (id: string, name: string) => provider(id, name, { snapshot: { state: "available", authenticated: true } });

let root: Root;
let host: HTMLDivElement;
type Callback = ReturnType<typeof vi.fn<() => void>>;
let props: { onNext: Callback; onSkip: Callback; onOpenProviders: Callback };

function mount(instances: InstanceInfo[]) {
  store.request.mockResolvedValue({ instances });
  const value = { state: { ...initialState, instances }, dispatch: store.dispatch } as never;
  act(() => root.render(createElement(BotEditorStore, { value, children: createElement(ProvidersBeat, props) })));
}
const button = (text: string) => Array.from(host.querySelectorAll("button")).find((b) => b.textContent === text);
const rowNames = () => Array.from(host.querySelectorAll("[data-provider-row]")).map((row) => row.querySelector("span span")?.textContent);

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  setLocale("en");
  store.request.mockReset();
  store.dispatch.mockReset();
  props = { onNext: vi.fn<() => void>(), onSkip: vi.fn<() => void>(), onOpenProviders: vi.fn<() => void>() };
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

describe("the providers screen, something ready", () => {
  it("lists only the ready providers, by the catalog's names", () => {
    mount([ready("p1", "Provider Alpha"), provider("p2", "Provider Beta"), ready("p3", "Provider Gamma")]);
    expect(host.querySelector("h1")?.textContent).toBe("You are ready");
    expect(host.textContent).toContain("Hattera found 2 AI providers on this computer, signed in.");
    expect(rowNames()).toEqual(["Provider Alpha", "Provider Gamma"]);
    expect(host.textContent).toContain("Signed in on this computer");
    expect(host.textContent).not.toContain("Provider Beta");
  });

  it("says one provider in the singular", () => {
    mount([ready("p1", "Provider Alpha")]);
    expect(host.textContent).toContain("Hattera found 1 AI provider on this computer");
  });

  it("offers one link to more providers, and Continue moves on", () => {
    mount([ready("p1", "Provider Alpha")]);
    act(() => button("Add more providers")!.click());
    expect(props.onOpenProviders).toHaveBeenCalledOnce();
    act(() => button("Continue")!.click());
    expect(props.onNext).toHaveBeenCalledOnce();
  });
});

describe("the providers screen, nothing ready", () => {
  const waiting = [
    provider("t1", "Needs a Terminal One"),
    provider("k1", "Needs a Key", { install: { settings: "connections" } }),
    provider("t2", "Needs a Terminal Two"),
    provider("s1", "Signs In Only", { snapshot: { state: "available", authenticated: false } }),
    provider("a1", "App Installs It", { install: { server: { package: "x" } } }),
  ];

  it("offers the three quickest, from their own setup data", () => {
    mount(waiting);
    expect(host.querySelector("h1")?.textContent).toBe("Connect one provider");
    expect(rowNames()).toEqual(["Signs In Only", "App Installs It", "Needs a Key"]);
    expect(host.textContent).toContain("Installed. Sign in to start");
    expect(host.textContent).toContain("Hattera installs it for you");
  });

  it("keeps the rest behind See all providers", () => {
    mount(waiting);
    act(() => button("See all providers")!.click());
    expect(rowNames()).toEqual(["Signs In Only", "App Installs It", "Needs a Key", "Needs a Terminal One", "Needs a Terminal Two"]);
  });

  it("opens a provider's setup under its row", () => {
    mount(waiting);
    act(() => button("Set up")!.click());
    expect(host.querySelector("[data-setup-for]")?.getAttribute("data-setup-for")).toBe("s1");
  });

  it("keeps Continue off until one is ready; Skip for now moves on", () => {
    mount(waiting);
    expect(button("Continue")!.disabled).toBe(true);
    act(() => button("Skip for now. Your bot can chat once one is set up.")!.click());
    expect(props.onSkip).toHaveBeenCalledOnce();
  });
});

describe("the providers screen, with a setup in other tools", () => {
  const source = { tool: "one", toolLabel: "Tool One", path: "x" };
  const found = (rules: string[]) => ({ tools: [{ id: "one", label: "Tool One", problems: [] }], projects: [], offeredBefore: [], plan: { rules: rules.map((text) => ({ id: text, text, topic: "", scope: { kind: "everywhere" }, sources: [source], marks: [] })), skills: [], notes: [], questions: [], leftOut: [] } });
  const answer = (imports: unknown[], rules: string[]) => store.request.mockImplementation(async (route: { path: string }) =>
    route.path === "/api/bring-setup" ? { imports, run: null } : route.path.startsWith("/api/bring-setup") ? found(rules) : { instances: [ready("p1", "Provider Alpha")] });
  const settle = () => act(async () => { await new Promise((done) => setTimeout(done, 0)); });
  const open = async (more: { hosted?: boolean } = {}) => {
    const value = { state: { ...initialState, instances: [ready("p1", "Provider Alpha")] }, dispatch: store.dispatch } as never;
    act(() => root.render(createElement(BotEditorStore, { value, children: createElement(ProvidersBeat, { ...props, ...more }) })));
    await settle();
  };
  const offer = () => host.querySelector("[data-setup-offer]");

  it("offers it on this screen, and comes back here", async () => {
    answer([], ["Be kind."]);
    await open();
    expect(offer()!.textContent).toContain("rules and skills you already have, in Tool One.");
    act(() => button("Bring them in")!.click());
    expect(host.querySelector("h1")!.textContent).toBe("Bring your setup");
    expect(host.textContent).toContain("Be kind.");
    act(() => button("Back")!.click());
    expect(host.querySelector("h1")!.textContent).toBe("You are ready");
    act(() => button("Continue")!.click());
    expect(props.onNext).toHaveBeenCalledOnce();
  });

  it("says nothing when there is nothing, when it was done before, or on a hosted server", async () => {
    answer([], []);
    await open();
    expect(offer()).toBeNull();
    for (const [imports, more] of [[[{ id: "i" }], {}], [[], { hosted: true }]] as const) {
      act(() => root.unmount());
      root = createRoot(host);
      answer([...imports], ["Be kind."]);
      await open(more);
      expect(offer()).toBeNull();
    }
  });
});
