import { describe, expect, it } from "vitest";
import { DIRECT_APPS, directAppOf, directServerOf, freeServerName, isDirectConnected, needsSetup } from "./direct-apps";

describe("An app the person registers first", () => {
  const github = DIRECT_APPS.find((app) => app.slug === "github")!;
  it("needs that once: not with a saved client ID, and not with a key that works", () => {
    expect(needsSetup(github, undefined)).toBe(true);
    const server = { name: "github", url: github.url, type: "http" };
    expect(needsSetup(github, { ...server, auth: "needs-sign-in" })).toBe(true);
    expect(needsSetup(github, { ...server, oauth: { clientId: "mine" }, auth: "needs-sign-in" })).toBe(false);
    expect(needsSetup(github, { ...server, headerKeys: ["Authorization"] })).toBe(false);
    expect(needsSetup(github, { ...server, headerKeys: ["Authorization"], auth: "needs-sign-in" })).toBe(true);
    expect(needsSetup(DIRECT_APPS[1]!, undefined)).toBe(false);
  });
  it("opens a page of the app itself", () => {
    for (const { setup, domain } of DIRECT_APPS) if (setup) expect(new URL(setup.page).origin).toBe(`https://${domain}`);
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
