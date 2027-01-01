import { afterEach, describe, expect, it, vi } from "vitest";
import { DIRECT_APPS, directAppOf, directServerOf, freeServerName, isDirectConnected } from "./direct-apps";

describe("An app that needs Hattera's own registration", () => {
  afterEach(() => { vi.doUnmock("../../shared/app-sign-in"); vi.resetModules(); });
  const withRegistration = async (clientId: string) => {
    vi.resetModules();
    vi.doMock("../../shared/app-sign-in", async (original) => {
      const real = await original<typeof import("../../shared/app-sign-in")>();
      return { ...real, appSignInClient: (url: string) => real.appSignInClient(url, [{ url: real.GITHUB_MCP_URL, clientId, scopes: [], device: true }]) };
    });
    return import("./direct-apps");
  };
  it("is offered once Hattera has its client ID there, and not as a button that cannot work", async () => {
    expect((await withRegistration("")).directAppBySlug("github")).toBeUndefined();
    const { directAppBySlug, directAppOf: appOf } = await withRegistration("hattera");
    expect(directAppBySlug("github")).toBeDefined();
    expect(appOf({ type: "http", url: "https://api.githubcopilot.com/mcp" })).toBe(directAppBySlug("github"));
  });
});

describe("Apps that connect directly", () => {
  it.each(DIRECT_APPS.map((app) => [app.label, app] as const))("recognizes %s by its official address, whatever its local name", (_label, app) => {
    expect(new URL(app.url).protocol).toBe("https:");
    expect(directAppOf({ type: "http", url: app.url })).toBe(app);
    const bare = app.url.replace(/\/$/, "");
    for (const url of [bare, `${bare}/`]) expect(directAppOf({ type: "http", url })).toBe(app);
    const { host, pathname } = new URL(bare);
    for (const url of [`http://${host}${pathname}`, `https://${host}.evil.test${pathname}`, `${bare}?key=secret`, `${bare}#hash`, `https://key@${host}${pathname}`, `https://${host}/docs`, `${bare}//`, "invalid"]) {
      expect(directAppOf({ type: "http", url }), url).toBeUndefined();
    }
    expect(directAppOf({ type: "sse", url: app.url })).toBeUndefined();
  });
  it("has one row per app and address, and a name the server accepts", () => {
    expect(new Set(DIRECT_APPS.map((app) => app.slug)).size).toBe(DIRECT_APPS.length);
    expect(new Set(DIRECT_APPS.map((app) => app.url)).size).toBe(DIRECT_APPS.length);
    for (const app of DIRECT_APPS) expect(app.slug).toMatch(/^[a-z][a-z0-9_-]{0,27}$/);
  });
  it("does not replace an existing server with the same name", () => {
    expect(freeServerName([], "notion")).toBe("notion");
    expect(freeServerName([{ name: "notion" }, { name: "notion-2" }], "notion")).toBe("notion-3");
    expect(freeServerName([{ name: "notion-2" }], "notion")).toBe("notion");
  });
  it("counts as connected only when it is on and there is something to get in with", () => {
    const on = { name: "a", enabled: true };
    expect(isDirectConnected({ ...on, auth: "signed-in" })).toBe(true);
    expect(isDirectConnected({ ...on, headerKeys: ["authorization"] })).toBe(true);
    expect(isDirectConnected({ ...on, headerKeys: ["Authorization"], auth: "needs-sign-in" })).toBe(false);
    expect(isDirectConnected({ ...on, headerKeys: ["X-Team"] })).toBe(false);
    expect(isDirectConnected(on)).toBe(false);
    expect(isDirectConnected({ ...on, enabled: false, auth: "signed-in" })).toBe(false);
  });
  it("speaks for the server that works when an app has two", () => {
    const app = DIRECT_APPS[1]!;
    const off = { name: "first", type: "http", url: app.url, enabled: false };
    const works = { name: "second", type: "http", url: app.url, enabled: true, auth: "signed-in" as const };
    expect(directServerOf([off, works], app)).toBe(works);
    expect(directServerOf([off], app)).toBe(off);
    expect(directServerOf([{ ...works, url: "https://other.example/mcp" }], app)).toBeUndefined();
    expect(directServerOf(null, app)).toBeUndefined();
  });
});
