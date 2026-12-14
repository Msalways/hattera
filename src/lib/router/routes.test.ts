import { describe, expect, it } from "vitest";
import { APP_SETTINGS_SECTIONS, formatRoute, parseRoute, sameRoute, type Route } from "./routes";

const home: Route = { view: { kind: "home" } };

describe("route table", () => {
  const cases: Array<[string, Route]> = [
    ["/", home],
    ["/bot/scout", { view: { kind: "bot", botId: "scout" } }],
    ["/bot/scout/thread/qa-245", { view: { kind: "bot", botId: "scout", threadId: "qa-245" } }],
    ["/room/standup", { view: { kind: "room", roomId: "standup" } }],
    ["/room/standup/thread/standup-1", { view: { kind: "room", roomId: "standup", threadId: "standup-1" } }],
    ["/routines", { view: { kind: "routines" } }],
    ["/team-map", { view: { kind: "team-map" } }],
    ["/bot/scout/thread/qa-245?settings=engines", { view: { kind: "bot", botId: "scout", threadId: "qa-245" }, settings: "engines" }],
    ["/routines?settings=routing", { view: { kind: "routines" }, settings: "routing" }],
    ["/bot/scout/thread/qa-245?panel=library", { view: { kind: "bot", botId: "scout", threadId: "qa-245" }, panel: "library" }],
    ["/bot/scout?settings=engines&panel=computer", { view: { kind: "bot", botId: "scout" }, settings: "engines", panel: "computer" }],
  ];

  it.each(cases)("reads %s and writes it back the same", (url, route) => {
    const parsed = new URL(url, "http://127.0.0.1");
    expect(parseRoute(parsed.pathname, parsed.search)).toEqual(route);
    expect(formatRoute(route)).toBe(url);
  });

  it("encodes ids that carry URL characters, and reads them back", () => {
    const route: Route = { view: { kind: "bot", botId: "a b/c", threadId: "t?#%" } };
    const url = new URL(formatRoute(route), "http://127.0.0.1");
    expect(url.pathname).toBe("/bot/a%20b%2Fc/thread/t%3F%23%25");
    expect(parseRoute(url.pathname, url.search)).toEqual(route);
  });

  it("takes a trailing slash as the same place", () => {
    expect(parseRoute("/team-map/", "")).toEqual({ view: { kind: "team-map" } });
    expect(parseRoute("/bot/scout/", "")).toEqual({ view: { kind: "bot", botId: "scout" } });
  });

  it("knows nothing of paths outside the table, nor of broken ids", () => {
    for (const path of ["/pair", "/desktop-viewer", "/bot", "/bot/scout/thread", "/bot/scout/extra", "/room/a/thread/b/c", "/nope", "/bot/%E0%A4%A"]) {
      expect(parseRoute(path, "")).toBeNull();
    }
  });

  it("drops a Settings section it does not know, keeping the view", () => {
    expect(parseRoute("/team-map", "?settings=nope")).toEqual({ view: { kind: "team-map" } });
    expect(parseRoute("/team-map", "?settings=")).toEqual({ view: { kind: "team-map" } });
  });

  it("opens the right panel on a tab only beside a bot's conversation", () => {
    expect(parseRoute("/bot/scout", "?panel=details")).toEqual({ view: { kind: "bot", botId: "scout" }, panel: "details" });
    expect(parseRoute("/bot/scout", "?panel=nope")).toEqual({ view: { kind: "bot", botId: "scout" } });
    expect(parseRoute("/team-map", "?panel=details")).toEqual({ view: { kind: "team-map" } });
    expect(parseRoute("/room/standup", "?panel=library")).toEqual({ view: { kind: "room", roomId: "standup" } });
    expect(sameRoute({ view: { kind: "bot", botId: "a" }, panel: "details" }, { view: { kind: "bot", botId: "a" } })).toBe(false);
  });

  it("ignores other query parameters: one-shot desktop requests are not routes", () => {
    expect(parseRoute("/", "?desktop-settings=phone&settings=general")).toEqual({ ...home, settings: "general" });
  });

  it("lists every Settings section exactly once", () => {
    expect(new Set(APP_SETTINGS_SECTIONS).size).toBe(APP_SETTINGS_SECTIONS.length);
  });

  it("compares routes by what they show", () => {
    expect(sameRoute({ view: { kind: "bot", botId: "a", threadId: "t" } }, { view: { kind: "bot", botId: "a", threadId: "t" } })).toBe(true);
    expect(sameRoute({ view: { kind: "bot", botId: "a", threadId: "t" } }, { view: { kind: "bot", botId: "a" } })).toBe(false);
    expect(sameRoute({ view: { kind: "routines" }, settings: "general" }, { view: { kind: "routines" } })).toBe(false);
  });
});
