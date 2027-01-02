import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StoreProvider, type InstanceInfo } from "@/state/store";
import { EngineSetup } from "./EngineSetup";
import { splitByConnection, type PlanProvider } from "./planUsageReport";

afterEach(() => vi.unstubAllGlobals());
const engine = (over: Partial<InstanceInfo>): InstanceInfo => ({ instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude", enabled: true,
  models: { default: "", options: [] }, snapshot: { state: "available", authenticated: false }, install: { signInCommand: "claude" }, ...over }) as InstanceInfo;
const render = (instance: InstanceInfo) => {
  vi.stubGlobal("window", { ogb: { platform: "darwin" } });
  return renderToStaticMarkup(createElement(StoreProvider, null, createElement(EngineSetup, { instance })));
};

describe("Another way in on the setup card", () => {
  it("stands beside Claude's own sign-in, not in its place", () => {
    const html = render(engine({ authentication: { method: "paste-code" }, accountSetup: { access: { route: null, values: {} } } } as never));
    expect(html).toContain("Claude");
    expect(html).toContain('data-provider-access="token"');
    for (const name of ["Long-lived token", "Amazon Bedrock", "Google Vertex AI", "Microsoft Foundry"]) expect(html).toContain(name);
    expect(html).toMatch(/<input[^>]*type="password"/);
  });

  it("shows what is in use, without its secret, and how to remove it", () => {
    const html = render(engine({ driverKind: "geminiAgent", displayName: "Gemini", install: { signInCommand: "gemini" },
      accountSetup: { form: "key", access: { route: "vertex", values: { project: "my-project", location: "global" } } } } as never));
    expect(html).toContain('data-provider-access="vertex"');
    expect(html).toContain('value="my-project"');
    expect(html).toContain("Remove this and use the sign-in");
  });
});

describe("Usage for connected accounts", () => {
  const row = (id: string, metrics: unknown[] = []) => ({ id, name: id, ok: true, reporting: { metrics } }) as unknown as PlanProvider;
  it("lists an engine nobody connected apart, and never hides one that reported something", () => {
    const instances = [engine({ instanceId: "codex", driverKind: "codex", snapshot: { state: "available", authenticated: true } as never }),
      engine({ instanceId: "chatgpt", driverKind: "codex" }), engine({ instanceId: "expired" }), engine({ instanceId: "gone", snapshot: { state: "unavailable" } as never })];
    const { shown, unconnected } = splitByConnection([row("codex"), row("chatgpt"), row("expired", [{}]), row("gone"), row("unknown")], instances);
    expect(shown.map(({ id }) => id)).toEqual(["codex", "expired", "unknown"]);
    expect(unconnected.map(({ id }) => id)).toEqual(["chatgpt", "gone"]);
  });
});
