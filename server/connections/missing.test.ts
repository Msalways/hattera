import { expect, it } from "vitest";

import { missingAppsNotice, missingAppsPrompt, openingApps } from "./missing.ts";

it("tells the bot which apps are missing, and not to act as if it had them", () => {
  expect(missingAppsPrompt([])).toBe("");
  const words = missingAppsPrompt([{ name: "wiki", why: "unreachable" }, { name: "mail", why: "sign-in" }]);
  expect(words).toMatch(/^ Missing apps: "wiki", "mail"\./);
  expect(words).toContain("Do not act as if you had used a missing app");
});

it("says which apps a turn waits for", () => {
  expect(openingApps(["wiki", "mail"]).spoken).toBe("Waiting for wiki, mail to answer");
});

it("tells the person which app it was, and what to do", () => {
  expect(missingAppsNotice([{ name: "wiki", why: "unreachable" }])).toBe(
    'The bot works without an app: "wiki" did not start or could not be reached. Open Plugins → MCP servers and use Test there to see why.');
  const both = missingAppsNotice([{ name: "wiki", why: "unreachable" }, { name: "mail", why: "sign-in" }, { name: "desk", why: "unreachable" }]);
  expect(both).toMatch(/^The bot works without 3 apps: "mail" did not accept Hattera without a new sign-in or key\./);
  expect(both).toContain('"wiki", "desk" did not start or could not be reached');
});
